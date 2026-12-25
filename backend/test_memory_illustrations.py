"""Vietnamese word-to-picture regressions. No production child data or network."""

import unittest
import unicodedata

from app.schemas.memory_game import SceneSpec
from app.services.games.memory_game_evaluator import (
    detect_mentioned_object_ids,
    evaluate_memory_attempt_deterministic,
)
from app.services.games.memory_scene_generator import (
    SPRITE_CATALOG,
    THEME_KEYS,
    bboxes_overlap,
    generate_scene_spec,
    get_themes_catalog,
    illustrate_practice_words,
    recommend_theme_for_words,
)


def scene(*words, seed=23, theme="sunny_garden", grade=1):
    return generate_scene_spec(
        child_grade=grade,
        difficulty_level=grade,
        scene_seed=seed,
        theme_key=theme,
        focus_words=list(words),
    )


class WordPictureTest(unittest.TestCase):
    def test_compounds_outside_the_drawn_set_are_grounded_in_their_own_right(self):
        names = ("hươu cao cổ", "xe đạp", "cá heo")
        spec = scene(*names)
        self.assertEqual(spec.matched_focus_words, list(names))
        objects = [obj for obj in spec.objects if obj.is_focus_word]
        self.assertEqual({obj.name_vi for obj in objects}, set(names))
        self.assertEqual(len({obj.illustration.subject for obj in objects}), 3)
        self.assertEqual(recommend_theme_for_words(["cá heo"]), "seaside_morning")

    def test_semantic_composition_is_not_a_lookup_of_prebuilt_pictures(self):
        for word, effect, count in (
            ("hai con voi", "still", 2),
            ("ba con voi", "still", 3),
            ("đàn ong", "fly", 3),
            ("chim hót", "sing", 1),
            ("thỏ ăn cà rốt", "eat", 1),
            ("cá heo bơi", "swim", 1),
            ("mèo bên cạnh quả bóng", "beside", 1),
        ):
            with self.subTest(word=word):
                spec = scene(word)
                self.assertEqual(spec.matched_focus_words, [word])
                obj = next(o for o in spec.objects if o.is_focus_word)
                self.assertEqual(obj.count, count)
                self.assertEqual(obj.illustration.effect, effect)
                self.assertEqual(obj.illustration.companion is not None, effect in ("eat", "beside"))
        one = next(o for o in scene("mèo bên cạnh quả bóng").objects if o.is_focus_word)
        two = next(o for o in scene("mèo bên cạnh xe đạp").objects if o.is_focus_word)
        self.assertEqual(one.illustration.subject, two.illustration.subject)
        self.assertNotEqual(one.illustration.companion, two.illustration.companion)

    def test_explicit_quantities_and_colors_control_both_the_scene_and_the_clue(self):
        for word, key, count, color in (
            ("hai quả bóng đỏ", "garden_ball", 2, "đỏ"),
            ("ba cánh diều màu tím", "paper_kite", 3, "tím"),
            ("diều giấy xanh dương", "paper_kite", 1, "xanh dương"),
            ("hai quả táo màu đỏ", "art_1f34e", 2, "đỏ"),
        ):
            with self.subTest(word=word):
                spec = scene(word)
                self.assertEqual(spec.matched_focus_words, [word])
                target = next(o for o in spec.objects if o.is_focus_word)
                self.assertEqual((target.sprite_key, target.count, target.color_vi), (key, count, color))
                card, = illustrate_practice_words([word])
                self.assertEqual((card.sprite_key, card.count, card.color_hex), (key, count, target.color_hex))
        self.assertEqual(illustrate_practice_words(["cá heo màu đỏ", "bóng mờ", "bốn con voi", "ba quả bóng màu xám"]), [])

    def test_drawable_action_clues_do_not_imply_recall_of_a_specific_noun(self):
        words = ["ríu rít", "lấp lánh", "bơi lội", "bay lượn", "kiên trì"]
        pictures = illustrate_practice_words(words)
        self.assertEqual([card.word for card in pictures], words[:-1])
        self.assertEqual([card.illustration.effect for card in pictures], ["sing", "sparkle", "swim", "fly"])
        self.assertEqual(scene(*words).matched_focus_words, [])

    def test_water_and_flying_subjects_land_in_matching_places(self):
        for seed in range(12):
            spec = scene("cá heo bơi", "bướm bay", "xe đạp", theme="seaside_morning", seed=seed)
            objects = {o.focus_word_vi: o for o in spec.objects}
            self.assertLess(objects["bướm bay"].bbox.y, 0.3)
            self.assertTrue(0.38 <= objects["cá heo bơi"].bbox.y <= 0.42)
            self.assertGreater(objects["xe đạp"].bbox.y, 0.65)

    def test_words_keep_accents_and_cannot_silently_change_meaning(self):
        decomposed = unicodedata.normalize("NFD", "Hươu cao cổ")
        spec = scene(decomposed, "kiên trì", "điều", "quả", "cá heo đất")
        self.assertEqual(spec.matched_focus_words, ["Hươu cao cổ"])
        self.assertIn("kiên trì", spec.creative_focus_words)
        self.assertFalse(scene("bàn tay áo", "cầu thủ", "cá heo đỏ", "xe đạp hót").matched_focus_words)
        fish = next(obj for obj in scene("cá").objects if obj.is_focus_word)
        self.assertNotIn(fish.id, detect_mentioned_object_ids(scene("cá"), "cà"))

    def test_color_and_number_agree_with_the_art_even_in_feedback(self):
        spec = scene("ba quả táo đỏ", "hai con voi", "xe đạp")
        self.assertEqual(len(spec.matched_focus_words), 3)
        apple = next(o for o in spec.objects if o.count == 3)
        self.assertEqual(apple.color_vi, "đỏ")
        self.assertIn("táo", apple.name_vi)
        elephant = next(o for o in spec.objects if o.count == 2)
        self.assertIsNone(elephant.color_vi)
        self.assertNotIn("màu", elephant.hint_tiers.tier_2)
        self.assertNotIn("màu", elephant.hint_tiers.tier_3)
        missed = evaluate_memory_attempt_deterministic(
            scene_spec=spec, stage="RECALL", response_text="Chưa nhớ"
        ).missed_facts
        self.assertNotIn("màu", next(f for f in missed if f.object_id == elephant.id).detail_vi)
        answer = ", ".join(
            f"{obj.count} {obj.name_vi} ở {obj.position_zone}" + (f" màu {obj.color_vi}" if obj.color_vi else "")
            for obj in spec.objects
        )
        result = evaluate_memory_attempt_deterministic(scene_spec=spec, stage="RECALL", response_text=answer)
        self.assertEqual(result.factual_score, 100)
        self.assertNotIn("color", next(f for f in result.matched_facts if f.object_id == elephant.id).matched_attributes)

    def test_qa_011_ferris_wheel_shorthand_matches_the_known_picture(self):
        spec = scene(
            "đèn ông sao", "mặt trăng", "thỏ ngọc", "chuông", "vòng đu quay",
            theme="mid_autumn_yard", seed=5, grade=2,
        )
        wheel = next(o for o in spec.objects if o.sprite_key == "art_1f3a1")
        answer = (
            "Có hai đèn sao màu tím bên trái, mặt trăng bên phải, "
            "hai con thỏ ở giữa, một cái chuông và một vòng quay."
        )
        ev = evaluate_memory_attempt_deterministic(scene_spec=spec, stage="RECALL", response_text=answer)
        exact = evaluate_memory_attempt_deterministic(
            scene_spec=spec, stage="RECALL", response_text=answer.replace("vòng quay", "vòng đu quay"),
        )
        self.assertIn(wheel.id, {f.object_id for f in ev.matched_facts})
        self.assertEqual(ev.missed_facts, [])
        self.assertEqual(ev.factual_score, exact.factual_score)
        self.assertIn(wheel.id, detect_mentioned_object_ids(spec, "mot vong quay"))
        self.assertIn(wheel.id, detect_mentioned_object_ids(spec, "vòng quay"))
        self.assertNotIn(wheel.name_vi, ev.used_focus_words)

    def test_qa_011_shorthand_does_not_match_other_round_or_rotating_objects(self):
        spec = scene("ngựa đu quay", "vòng đu quay", theme="mid_autumn_yard", seed=5, grade=2)
        wheel = next(o for o in spec.objects if o.sprite_key == "art_1f3a1")
        carousel = next(o for o in spec.objects if o.sprite_key == "art_1f3a0")
        self.assertEqual(detect_mentioned_object_ids(spec, "một vòng quay"), {wheel.id})
        self.assertNotIn(wheel.id, detect_mentioned_object_ids(spec, "vòng tròn"))
        self.assertNotIn(wheel.id, detect_mentioned_object_ids(spec, "quay"))
        self.assertEqual(detect_mentioned_object_ids(spec, "ngựa đu quay"), {carousel.id})
        without_wheel = spec.model_copy(update={"objects": [obj for obj in spec.objects if obj.id != wheel.id]})
        self.assertEqual(detect_mentioned_object_ids(without_wheel, "vòng quay"), set())

    def test_earlier_snapshots_and_verified_names_keep_working(self):
        spec = scene("diều giấy", "mèo mướp", "bướm xinh")
        data = spec.model_dump()
        for obj in data["objects"]:
            obj.pop("illustration", None)
        restored = SceneSpec.model_validate(data)
        self.assertEqual({o.sprite_key for o in restored.objects}, {"paper_kite", "tabby_cat", "butterfly"})
        self.assertTrue(all(o.color_vi is not None for o in restored.objects))

    def test_variety_without_a_word_list_and_reproducible_placement(self):
        self.assertGreater(get_themes_catalog().total_sprites, len(SPRITE_CATALOG) + 100)
        for theme in THEME_KEYS:
            seen = set()
            for seed in range(16):
                spec = scene(seed=seed, theme=theme, grade=5)
                self.assertEqual(spec, scene(seed=seed, theme=theme, grade=5))
                self.assertEqual(spec, SceneSpec.model_validate_json(spec.model_dump_json()))
                seen.update(o.sprite_key for o in spec.objects if o.illustration)
                for i, obj in enumerate(spec.objects):
                    self.assertTrue(all(not bboxes_overlap(obj.bbox, b.bbox, 0.01) for b in spec.objects[i+1:]))
            self.assertGreater(len(seen), 3, theme)
