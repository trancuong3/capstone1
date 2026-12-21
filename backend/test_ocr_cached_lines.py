"""Regression checks for CPU-only, independently verified line decoding."""
from __future__ import annotations

from importlib.util import find_spec
import math
import os
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from app.services import ocr_engine as ocr


class LineRoutingTests(unittest.TestCase):
    def setUp(self):
        class Predictor:
            device = "cpu"
            config = {"predictor": {"beamsearch": False}}

        self.engine = Predictor()
        self.engine.predict_batch = Mock(return_value=["original"] * 4)
        self.images = [object() for _ in range(4)]
        engine_class = patch.object(ocr, "Predictor", Predictor)
        engine_class.start()
        self.addCleanup(engine_class.stop)
        enabled = patch.dict(os.environ, VIREAD_OCR_CACHED_DECODER="1")
        enabled.start()
        self.addCleanup(enabled.stop)

    def verify(self, profile="ORIGINAL", sha=None):
        ocr._verified_vietocr_instance(
            self.engine, model_profile=profile,
            checkpoint_sha256=sha or ocr._ORIGINAL_VIETOCR_SHA256, config_sha256=None,
        )

    def test_never_touch_unverified_finetuned_or_incompatible_predictors(self):
        with patch("app.services.ocr_cached_lines.predict_verified") as fast:
            ocr._predict_line_batch(self.engine, self.images)
            self.verify("FLOW1_EXTERNAL_TRDG")
            ocr._predict_line_batch(self.engine, self.images)
            self.verify(sha="0" * 64)
            ocr._predict_line_batch(self.engine, self.images)
            self.verify()
            self.engine.device = "cuda"
            ocr._predict_line_batch(self.engine, self.images)
            self.engine.device = "cpu"
            self.engine.config["predictor"]["beamsearch"] = True
            ocr._predict_line_batch(self.engine, self.images)
            self.engine.config["predictor"]["beamsearch"] = False
            ocr._predict_line_batch(self.engine, self.images[:3])
            with patch.dict(os.environ, VIREAD_OCR_CACHED_DECODER="0"):
                ocr._predict_line_batch(self.engine, self.images)
        fast.assert_not_called()
        self.assertEqual(self.engine.predict_batch.call_count, 7)

    def test_verified_cpu_uses_only_the_line_images_and_recovers_on_error(self):
        self.verify()
        with patch("app.services.ocr_cached_lines.predict_verified") as fast:
            fast.return_value = ["nghỉ", "nghĩ", "có", "cò"]
            self.assertEqual(ocr._predict_line_batch(self.engine, self.images), fast.return_value)
            fast.assert_called_once_with(self.engine, self.images)
            self.engine.predict_batch.assert_not_called()
            fast.side_effect = RuntimeError("simulated incompatible runtime")
            self.assertEqual(ocr._predict_line_batch(self.engine, self.images), ["original"] * 4)
            self.engine.predict_batch.assert_called_once_with(self.images)


@unittest.skipUnless(find_spec("torch"), "PyTorch is an optional OCR worker dependency")
class DecoderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import torch
        cls.torch = torch
        cls.threads = torch.get_num_threads()
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        cls.torch.set_num_threads(cls.threads)

    def test_verify_requires_every_token_up_to_and_including_first_stop(self):
        from app.services.ocr_cached_lines import _agrees
        t = self.torch
        # The first line ends earlier. Ignore only the suffix after its EOS.
        seq = t.tensor([[1, 4, 2, 7, 6], [1, 5, 6, 6, 2]])
        scores = t.zeros(2, 4, 8)
        scores.scatter_(-1, seq[:, 1:, None], 10.)
        scores[0, 2:] = 0
        self.assertTrue(_agrees(seq, scores))
        for i, j, symbol, value in [(0, 1, 6, 11.), (1, 0, 7, 10.),
                                     (1, 3, 7, 9.999), (0, 0, 4, float("nan")),
                                     (1, 1, 6, float("inf"))]:
            with self.subTest(row=i, col=j, value=value):
                changed = scores.clone()
                changed[i, j, symbol] = value
                self.assertFalse(_agrees(seq, changed))
        self.assertFalse(_agrees(seq, scores[:, :-1]))
        self.assertFalse(_agrees(seq[:, :-1], scores[:, :-1]))

    def test_mixed_width_cache_matches_each_independent_causal_decoder(self):
        from app.services.ocr_cached_lines import _propose
        t = self.torch
        with t.random.fork_rng(devices=[]), t.inference_mode():
            t.manual_seed(17411)
            d = 16
            layer = t.nn.TransformerDecoderLayer(d, 4, dim_feedforward=32, dropout=0)
            decoder = t.nn.TransformerDecoder(layer, 2, norm=t.nn.LayerNorm(d)).eval()
            fc = t.nn.Linear(d, 12)
            # No early EOS, so every iteration and the final length guard run.
            fc.bias[2] = -1000
            lang = SimpleNamespace(
                d_model=d, transformer=SimpleNamespace(decoder=decoder),
                embed_tgt=t.nn.Embedding(12, d), fc=fc,
                pos_enc=SimpleNamespace(pe=t.randn(129, 1, d)),
            )
            sources = [t.randn(n, d) for n in (3, 19, 7, 3)]
            proposed = _propose(lang, sources)
            self.assertEqual(tuple(proposed.shape), (4, 130))
            for row, source in enumerate(sources):
                ids = proposed[row, :-1, None]
                embedded = lang.embed_tgt(ids) * math.sqrt(d) + lang.pos_enc.pe
                mask = t.nn.Transformer.generate_square_subsequent_mask(len(ids))
                expected = fc(decoder(embedded, source[:, None], tgt_mask=mask))[:, 0].argmax(-1)
                self.assertTrue(t.equal(proposed[row, 1:], expected))
            fc.bias[2] = 1000
            self.assertEqual(_propose(lang, sources).tolist(), [[1, 2]] * 4)

    def test_replay_only_the_disputed_width_group_in_original_order(self):
        from app.services import ocr_cached_lines as cached
        t = self.torch
        model = Mock()
        model.cnn.side_effect = lambda batch: batch[:, 0].transpose(0, 1)
        lang = model.transformer
        lang.forward_encoder.side_effect = lambda source: source
        engine = SimpleNamespace(model=model, vocab=Mock(), predict_batch=Mock(return_value=["b", "d"]))
        engine.vocab.batch_decode.side_effect = lambda seq: [str(row[1]) for row in seq]
        proposed = t.tensor([[1, 4, 2, 2], [1, 5, 5, 2], [1, 6, 2, 2], [1, 7, 2, 2]])
        # The order of the groups differs from the reading order.
        groups = {10: [(0, t.zeros(1, 1, 1, 10))],
                  20: [(1, t.zeros(1, 1, 1, 20)), (3, t.zeros(1, 1, 1, 20))],
                  30: [(2, t.zeros(1, 1, 1, 30))]}

        def verify(prefix, memory):
            scores = t.zeros(len(memory[0]), len(prefix), 8)
            scores[:, :, 2] = 8
            scores[:, 0, 4 if memory.shape[-1] == 10 else 6] = 10
            return scores, memory

        lang.forward_decoder.side_effect = verify
        with patch.object(cached, "_propose", return_value=proposed):
            result = cached._decode_groups(engine, ["A", "B", "C", "D"], groups)
        self.assertEqual(result, ["4", "b", "6", "d"])
        engine.predict_batch.assert_called_once_with(["B", "D"])
        self.assertEqual(lang.forward_decoder.call_count, 3)


if __name__ == "__main__":
    unittest.main()
