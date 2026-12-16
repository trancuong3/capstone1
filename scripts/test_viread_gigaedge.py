"""No devices, network, SDK or speech required by default.

Run this file directly with --native to add offline checks using the verified
Windows SDK and three fixed development clips. No production data is used.
"""
from __future__ import annotations

from copy import deepcopy
import ctypes as c
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

from compare_viread_gigaedge import as_reference, fingerprint, read_rows, validate_row
from viread_noise.gigaedge import HOP, MAX_SAMPLES, NativeQuality48, Quality48, limit_process_tree, verify


class AdapterTests(unittest.TestCase):
    def test_digest_and_size_are_both_required(self):
        with tempfile.TemporaryDirectory() as temp:
            file = Path(temp) / "fixture"
            file.write_bytes(b"abc")
            digest = hashlib.sha256(b"abc").hexdigest()
            verify(file, 3, digest)
            for size, expected in ((4, digest), (3, "0" * 64)):
                with self.assertRaises(ValueError):
                    verify(file, size, expected)

    def test_handle_lifetime_latency_and_final_partial_frame(self):
        # A mock one-hop delay makes the expected trim independent of any SDK.
        engine = NativeQuality48.__new__(NativeQuality48)
        engine.model = c.c_void_p(1)
        contexts, buffers = [], {}

        def create(_, ctx, rate_in, rate_out):
            self.assertEqual((rate_in, rate_out), (16000, 16000))
            ctx._obj.value = 5
            contexts.append(5)
            return 0

        def send(frame, ptr, size):
            memory = c.create_string_buffer(frame)
            ptr._obj.value = c.addressof(memory)
            buffers[ptr._obj.value] = memory
            size._obj.value = len(frame)
            return 0

        def process(_, ctx, frame, length, ptr, size):
            self.assertEqual(length, 4 * HOP)
            self.assertEqual(ctx.value, 5)
            previous.append(frame)
            return send(previous.pop(0), ptr, size)

        engine.CreateContext = create
        engine.DestroyContext = lambda model, ctx: contexts.remove(ctx._obj.value)
        engine.ProcessChunkFp = process
        engine.GetFinalChunkFp = lambda model, ctx, ptr, size: send(previous.pop(0), ptr, size)
        engine.release = lambda ptr: buffers.pop(ptr.value)
        for n in (1, HOP - 1, HOP, HOP + 1, HOP * 10 + 7):
            previous = [bytes(4 * HOP)]
            pcm = b"abcd" * n
            self.assertEqual(engine.process(pcm), pcm)
            self.assertEqual((contexts, buffers, previous), ([], {}, []))
        self.assertRaises(ValueError, engine.process, b"")
        self.assertRaises(ValueError, engine.process, b"abc")
        self.assertRaises(ValueError, engine.process, bytes((MAX_SAMPLES + 1) * 4))
        previous = [bytes(4 * HOP)]
        engine.ProcessChunkFp = lambda *args: -3
        with self.assertRaises(RuntimeError):
            engine.process(b"abcd")
        self.assertEqual(contexts, [])

    def test_denies_incomplete_duplicate_or_unpaired_measurements(self):
        plan = {"experiment": "fleurs-v1", "worker_sha256": "fixture"}
        run = fingerprint(plan)
        item = {"tokens": 5, "errors": 2, "del": 1, "ins": 0, "tone_only_sub": 1,
                "chars": 15, "char_errors": 4, "decode_ms": 0.123}
        row = {"run": run, "case": 0, "condition": "clean", "snr": None,
               "samples": 2000, "results": {"full": item}, "filter_ms": 0.125}
        base = {(0, "clean"): deepcopy(row)}
        self.assertEqual(validate_row(row, run, base), (0, "clean"))
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "results.jsonl"
            self.assertRaises(ValueError, read_rows, path, run, base)
            path.write_text((json.dumps(row) + "\n") * 2, encoding="utf-8")
            self.assertRaises(ValueError, read_rows, path, run, base)
        for key, wrong in (("case", False), ("samples", 1999), ("snr", 10), ("condition", "other"),
                           ("filter_ms", float("nan")), ("run", {**run, "blend": True})):
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate_row({**row, key: wrong}, run, base)
        for key, wrong in (("errors", 1), ("ins", -1), ("tokens", 4), ("chars", 16), ("del", True)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate_row({**row, "results": {"full": {**item, key: wrong}}}, run, base)

    def test_paired_reference_uses_locked_mix_not_raw_filter(self):
        dpdf = {"k": {"results": {"full": {"errors": 2}, "mix25": {"errors": 1}}}}
        self.assertEqual(as_reference(dpdf, "mix25")["k"]["results"]["full"]["errors"], 1)
        self.assertEqual(dpdf["k"]["results"]["full"]["errors"], 2)


@unittest.skipUnless("--native" in sys.argv, "Optional SDK and dev clips")
class NativeTests(unittest.TestCase):
    def test_alignment_and_context_reset(self):
        import numpy as np
        from scipy.signal import correlate, correlation_lags
        from viread_noise.corpus import read_fleurs
        clips = read_fleurs("dev", 24)
        with Quality48() as denoise:
            for _, _, x in clips[:3]:
                for sample in (x, x[len(x)//2:len(x)//2 + 3459]):
                    y = denoise(sample)
                    self.assertEqual(y.shape, sample.shape)
                    for n in (len(y), 2600):
                        z = correlate(y[-n:], sample[-n:])
                        self.assertEqual(int(correlation_lags(n, n)[np.argmax(z)]), 0)
            # A second context must not inherit speech from the previous one.
            self.assertTrue(np.all(denoise(np.zeros(3001, dtype="<f4")) == 0))
            x = clips[0][2][32000:36000]
            np.testing.assert_array_equal(denoise(x), denoise(x))
            for invalid in ([float("nan")], [], [[0], [0]]):
                self.assertRaises(ValueError, denoise, invalid)


if __name__ == "__main__":
    if "--native" in sys.argv:
        limit_process_tree()
        sys.argv.remove("--native")
    unittest.main()
