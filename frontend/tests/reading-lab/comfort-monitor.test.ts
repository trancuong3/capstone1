import { describe, expect, it } from "vitest";

import {
  ComfortMonitor,
  simulateComfort,
  type ComfortSample,
} from "@/lib/reading-lab/comfort-monitor";

const face = {
  kind: "face",
  scale: 0.24,
  tilt: 1,
  pitch: 0.46,
  left: 0.21,
  right: 0.18,
  aspect: 4 / 3,
} as const;
const near = { ...face, scale: 0.31 };

function calibrate(monitor: ComfortMonitor, sample: ComfortSample = face) {
  for (let time = 0; time < 2_400; time += 400)
    expect(monitor.observe(sample, time)).toBe("calibrating");
  expect(monitor.observe(sample, 2_400)).toBe("ready");
}

describe("Lời nhắc chỉ dựa vào thay đổi kéo dài so với mốc riêng", () => {
  it("keeps the stable high-resolution run after a noisy first distant frame", () => {
    const monitor = new ComfortMonitor();
    // Moving from 640 to 960 pixels, off-centre in a portrait camera.
    const sizes = [
      0.05699, 0.05364, 0.05184, 0.05319, 0.05118, 0.05267, 0.05263, 0.05284,
    ];
    for (const [i, scale] of sizes.entries()) {
      const sample = {
        kind: "partial",
        edge: "distant",
        aspect: 0.75,
        scale,
        pitch: 0.47,
        tilt: i ? -3 : 0.54,
      } as const;
      const status = monitor.observe(sample, i * 200);
      expect(status).toBe(i < 7 ? "calibrating" : "limited");
      if (i === 7) expect(monitor.preview(sample, status).eyes).toBeUndefined();
    }
  });

  it("never borrows duration from a discarded pose or skips an intervening movement", () => {
    const monitor = new ComfortMonitor();
    for (const [time, tilt] of [
      [0, 0],
      [600, 4],
      [700, 8],
      [800, 5],
      [900, 4],
      [1000, 5],
      [1100, 6],
      [1200, 4],
    ])
      expect(monitor.observe({ ...face, tilt }, time)).toBe("calibrating");
    expect(monitor.observe({ ...face, tilt: 4 }, 1800)).toBe("ready");
    monitor.resetReference();
    for (let i = 0; i < 12; ++i) {
      const tilt = i === 5 ? -7 : 1;
      expect(monitor.observe({ ...face, tilt }, i * 250)).toBe("calibrating");
    }
    expect(monitor.observe(face, 3000)).toBe("ready");
  });

  it("a short lean has live feedback, but no hint, enlargement or parent episode", () => {
    const notes: string[] = [];
    const monitor = new ComfortMonitor((reason) => notes.push(reason));
    calibrate(monitor);
    for (let t = 2800; t < 302000; t += 400) {
      const leaning = (t - 2800) % 96000 < 11600;
      const sample = leaning ? near : face;
      const status = monitor.observe(sample, t);
      expect(status).toBe("ready");
      expect(monitor.preview(sample, status).distance).toBe(
        leaning ? "near" : "steady",
      );
    }
    expect(notes).toEqual([]);
  });
  it("retains the original distance and roll after a distant face becomes clear", () => {
    const monitor = new ComfortMonitor();
    const far = {
      kind: "partial",
      edge: "distant",
      scale: 0.073,
      aspect: face.aspect,
      pitch: face.pitch,
      tilt: 0,
    } as const;
    for (let t = 0; t <= 1200; t += 200) monitor.observe(far, t);
    const clear = { ...face, scale: 0.079, tilt: 4 };
    for (let t = 1400; t < 2600; t += 200) monitor.observe(clear, t);
    expect(monitor.observe(clear, 2600)).toBe("ready");
    const tilted = { ...clear, tilt: 15 };
    expect(monitor.preview(tilted, monitor.observe(tilted, 2800)).head).toBe(
      "tilted",
    );
    const closer = { ...clear, scale: 0.092 };
    for (let t = 3000; t < 15000; t += 400)
      expect(monitor.observe(closer, t)).toBe("ready");
    expect(monitor.observe(closer, 15000)).toBe("near");
  });

  it("uses the seated reference across alternating small and complete detections and a gradual approach", () => {
    const monitor = new ComfortMonitor();
    const far = {
      kind: "partial",
      edge: "distant",
      scale: 0.1,
      aspect: 4 / 3,
      pitch: 0.46,
      tilt: 1,
    } as const;
    const clear = { ...face, scale: 0.101 };
    for (let t = 0; t <= 1200; t += 200) monitor.observe(far, t);
    for (let t = 1400; t <= 4200; t += 200) {
      const sample = t % 400 ? clear : far;
      const status = monitor.observe(sample, t);
      expect(status).toBe("limited");
      expect(monitor.preview(sample, status).distance).toBe("steady");
    }
    for (let t = 4400; t < 6400; t += 200) {
      const sample = { ...clear, scale: 0.111 + (t - 4400) * 0.000006 };
      const status = monitor.observe(sample, t);
      expect(monitor.preview(sample, status).distance).toBe("approaching");
    }
    const closer = { ...clear, scale: 0.126 };
    for (let t = 6400; t < 18400; t += 200)
      expect(monitor.observe(closer, t)).toBe("ready");
    expect(monitor.observe(closer, 18400)).toBe("near");
  });
  it("only suggests adjusting the reading angle after sustained lowering AND a change of pitch", () => {
    const notes: string[] = [];
    const monitor = new ComfortMonitor((reason) => notes.push(reason));
    const seated = { ...face, eyeLine: 0.42 };
    calibrate(monitor, seated);
    const lowered = { ...seated, eyeLine: 0.58, pitch: 0.58 };
    for (let t = 2800; t < 42800; t += 400) {
      const sample =
        t < 16800
          ? { ...seated, pitch: 0.58 }
          : t < 30800
            ? { ...seated, eyeLine: 0.58 }
            : lowered;
      const status = monitor.observe(sample, t);
      expect(status).toBe("ready");
      expect(monitor.preview(sample, status).head).toBe(
        t < 30800 ? "steady" : "lowered",
      );
    }
    expect(monitor.observe(lowered, 42800)).toBe("lowered");
    expect(notes).toEqual([]);
  });
  it.each(["near", "tilted", "lowered", "narrow"] as const)(
    "%s cần 12 giây liên tục, nghỉ rồi mới được nhắc lại",
    (mode) => {
      expect(simulateComfort(mode, "start")).toBe("ready");
      expect(simulateComfort(mode, "held")).toBe(mode);
      expect(simulateComfort(mode, "repeat")).toBe("rest");
      expect(simulateComfort(mode, "later")).toBe(mode);
    },
  );
  it("only compares proximity when a calibrated face leaves the frame partly", () => {
    expect(simulateComfort("partial", "start")).toBe("ready");
    expect(simulateComfort("partial", "held")).toBe("near");
    expect(simulateComfort("partial", "repeat")).toBe("rest");
    expect(simulateComfort("partial", "later")).toBe("near");
  });
  it.each(["multiple", "lighting", "blink", "down"] as const)(
    "%s không tạo lời nhắc trong bất kỳ khoảng thử nào",
    (mode) => {
      for (const moment of ["start", "held", "repeat", "later"] as const) {
        expect(simulateComfort(mode, moment)).toBe(
          mode === "blink" || mode === "down" ? "ready" : mode,
        );
      }
    },
  );
  it("mắt và mũi còn rõ khi cằm ra khỏi hình chỉ đủ để so độ gần với mốc cũ", () => {
    const monitor = new ComfortMonitor();
    const partial = {
      kind: "partial",
      aspect: face.aspect,
      scale: 0.41,
    } as const;
    for (let t = -6_000; t < 0; t += 400)
      expect(monitor.observe(partial, t)).toBe("framing");
    calibrate(monitor);
    for (let t = 2_800; t < 14_800; t += 400)
      expect(monitor.observe(partial, t)).toBe("ready");
    expect(monitor.observe(partial, 14_800)).toBe("near");
    expect(monitor.observe({ ...partial, scale: 0.24 }, 15_200)).toBe(
      "framing",
    );
    for (let t = 15_600; t < 19_200; t += 400)
      expect(monitor.observe({ ...partial, scale: 0.24 }, t)).toBe("framing");
    expect(monitor.observe(partial, 19_200)).toBe("framing");
  });
  it("không dùng khung bị cắt sau đổi tỷ lệ hình hoặc mất mốc", () => {
    for (const aspect of [NaN, 3 / 4, 0, Infinity]) {
      const monitor = new ComfortMonitor();
      calibrate(monitor);
      expect(
        monitor.observe({ kind: "partial", aspect, scale: 0.4 }, 2_800),
      ).toBe(aspect === 3 / 4 ? "framing" : "missing");
      expect(monitor.observe(near, 3_200)).toBe("calibrating");
    }
  });
  it("keeps a short transition into a close-up without counting the transition as evidence", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    const crop = { kind: "partial", scale: 0.27, aspect: face.aspect } as const;
    for (let t = 2_800; t < 4_400; t += 400)
      expect(monitor.observe(crop, t)).toBe("framing");
    const close = { ...crop, scale: 0.38 };
    for (let t = 4_400; t < 16_400; t += 400)
      expect(monitor.observe(close, t)).toBe("ready");
    expect(monitor.observe(close, 16_400)).toBe("near");
    expect(monitor.observe({ kind: "multiple" }, 16_800)).toBe("multiple");
    expect(monitor.observe(close, 17_200)).toBe("framing");
  });

  it("never sends a family note or establishes a baseline from a cropped face alone", () => {
    const notes: string[] = [];
    const monitor = new ComfortMonitor((reason) => notes.push(reason));
    for (let t = 0; t < 200_000; t += 400)
      expect(
        monitor.observe({ kind: "partial", scale: 0.4, aspect: 4 / 3 }, t),
      ).toBe("framing");
    expect(notes).toEqual([]);
    expect(monitor.observe(face, 200_000)).toBe("calibrating");
  });

  it.each(["near", "tilted"] as const)(
    "compares %s even when the chin was cropped from the first frame",
    (kind) => {
      const notes: string[] = [];
      const monitor = new ComfortMonitor((reason) => notes.push(reason));
      const crop = {
        kind: "partial",
        edge: "bottom",
        scale: 0.32,
        aspect: 4 / 3,
        pitch: 0.44,
        tilt: 2,
      } as const;
      for (let t = 0; t < 2400; t += 400) {
        const status = monitor.observe(crop, t);
        expect(status).toBe("framing");
        expect(monitor.preview(crop, status)).toMatchObject({
          framing: "bottom",
          progress: { kind: "calibrating" },
        });
      }
      expect(monitor.observe(crop, 2400)).toBe("limited");
      const moved =
        kind === "near" ? { ...crop, scale: 0.43 } : { ...crop, tilt: -17 };
      for (let t = 2800; t < 14800; t += 400) {
        const status = monitor.observe(moved, t);
        const preview = monitor.preview(moved, status);
        expect(preview.progress?.kind).toBe(kind);
        expect(preview.eyes).toBeUndefined();
        expect(preview[kind === "near" ? "distance" : "head"]).toBe(kind);
      }
      expect(monitor.observe(moved, 14800)).toBe(kind);
      for (let t = 15200; t < 225000; t += 400) {
        const current = t % 96000 < 15200 ? moved : crop;
        expect(monitor.observe(current, t)).not.toBe("narrow");
      }
      expect(notes).toEqual([]);
      // A full face starts a new, complete calibration. Never reuse the
      // provisional scale as the reference for an eyelid measurement.
      expect(monitor.observe(face, 225200)).toBe("calibrating");
      expect(monitor.observe({ kind: "multiple" }, 225600)).toBe("multiple");
      expect(monitor.observe(moved, 226000)).toBe("framing");
    },
  );

  it("does not turn a changing crop or unsupported geometry into a partial anchor", () => {
    const monitor = new ComfortMonitor();
    const moving = {
      kind: "partial",
      edge: "tight",
      scale: 0.4,
      aspect: 4 / 3,
      pitch: 0.4,
      tilt: 0,
    } as const;
    for (let t = 0; t < 12_000; t += 400)
      expect(
        monitor.observe({ ...moving, tilt: t % 800 === 0 ? 0 : 12 }, t),
      ).toBe("framing");
    for (const [index, bad] of [NaN, Infinity, -Infinity].entries())
      expect(
        monitor.observe({ ...moving, pitch: bad }, 12_000 + 400 * index),
      ).toBe("missing");
  });

  it("shows immediate live signals without sending a premature reminder", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    const narrow = { ...face, left: 0.1, right: 0.09 };
    const ahead = { ...face, scale: 0.28, tilt: 9 };
    let status = monitor.observe(ahead, 2800);
    expect(status).toBe("ready");
    expect(monitor.preview(ahead, status)).toEqual({
      distance: "approaching",
      head: "turn",
      eyes: "steady",
    });
    status = monitor.observe(narrow, 3200);
    expect(status).toBe("ready");
    expect(monitor.preview(narrow, status)).toMatchObject({
      eyes: "narrow",
      progress: { kind: "narrow", percent: 0 },
    });
    for (let t = 3600; t <= 15200; t += 400)
      status = monitor.observe(narrow, t);
    expect(status).toBe("narrow");
    expect(monitor.observe(face, 15600)).toBe("ready");
    status = monitor.observe(near, 16000);
    expect(status).toBe("rest");
    expect(monitor.preview(near, status)).toEqual({
      distance: "near",
      head: "steady",
      eyes: "steady",
    });
  });

  it("không suy ra nheo mắt khi góc cúi đầu thay đổi rõ", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    const smaller = { ...face, left: 0.1, right: 0.1 };
    for (let t = 2_800; t < 10_800; t += 400)
      expect(monitor.observe({ ...smaller, pitch: 0.59 }, t)).toBe("ready");
    for (let t = 10_800; t < 22_800; t += 400)
      expect(monitor.observe(smaller, t)).toBe("ready");
    expect(monitor.observe(smaller, 22_800)).toBe("narrow");
    expect(monitor.observe({ ...face, pitch: NaN }, 23_200)).toBe("missing");
  });
  it("một khung chao nhẹ chỉ trì hoãn nhắc gần, không tự đóng góp thời gian", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    for (let t = 2_800; t < 15_600; t += 400)
      expect(
        monitor.observe(t === 4_800 ? { ...face, scale: 0.29 } : near, t),
      ).toBe("ready");
    expect(monitor.observe(near, 15_600)).toBe("near");
  });
  it("không nối một lần lại gần với một chuỗi sát ngưỡng hay tín hiệu xen kẽ", () => {
    for (const intermittent of [true, false]) {
      const monitor = new ComfortMonitor();
      calibrate(monitor);
      for (let t = 2_800; t <= 24_000; t += 400)
        expect(
          monitor.observe(
            t === 2_800 || (intermittent && t % 800 === 0)
              ? near
              : { ...face, scale: 0.29 },
            t,
          ),
        ).toBe("ready");
    }
  });
  it("không cộng dồn các cặp khung gần rời rạc khi dao động kéo dài", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    for (let i = 0; i < 60; i++) {
      const sample = i % 3 === 2 ? { ...face, scale: 0.29 } : near;
      expect(monitor.observe(sample, 2800 + 400 * i)).toBe("ready");
    }
  });
  it("không dùng kích thước mặt chung cho mọi người", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor, near);
    for (let t = 2_800; t <= 9_600; t += 400)
      expect(monitor.observe(near, t)).toBe("ready");
  });
  it("trừ cả hai khoảng thời gian sát một khung nhắm cả hai mắt", () => {
    const monitor = new ComfortMonitor();
    const narrow = { ...face, left: 0.1, right: 0.09 };
    const closed = { ...face, left: 0.02, right: 0.02 };
    calibrate(monitor);
    for (let t = 2_800; t < 15_600; t += 400) {
      const sample = t === 8_800 ? closed : narrow;
      const status = monitor.observe(sample, t);
      expect(status).toBe("ready");
      const feedback = monitor.preview(sample, status);
      if (t === 8_800) {
        expect(feedback.eyes).toBe("closed");
        expect(feedback.progress).toBeUndefined();
      }
      if (t === 9_200) expect(feedback.progress?.percent).toBe(46);
    }
    expect(monitor.observe(narrow, 15_600)).toBe("narrow");
  });

  it("không nối qua mất dấu, đổi góc, đổi khoảng cách, chậm hoặc nhắm mắt nhiều lần", () => {
    const narrow = { ...face, left: 0.1, right: 0.09 };
    const closed = { ...face, left: 0.02, right: 0.02 };
    const controls: ComfortSample[][] = [
      [face],
      [closed, closed],
      [closed, narrow, closed],
      [{ ...closed, left: face.left }],
      [{ ...closed, pitch: 0.58 }],
      [{ ...closed, tilt: 10 }],
      [{ ...closed, scale: 0.28 }],
      [{ ...narrow, tilt: 10 }, closed],
      [closed, { ...narrow, tilt: 10 }],
      [{ kind: "partial", scale: face.scale, aspect: face.aspect }],
      [{ kind: "multiple" }],
      [{ kind: "missing" }],
      [{ kind: "lighting" }],
    ];
    for (const sequence of controls) {
      const monitor = new ComfortMonitor();
      calibrate(monitor);
      for (let t = 2_800; t <= 16_000; t += 400) {
        const sample = sequence[(t - 8_800) / 400] ?? narrow;
        expect(monitor.observe(sample, t)).not.toBe("narrow");
      }
    }
    for (const delayedAt of [8_800, 9_200]) {
      const monitor = new ComfortMonitor();
      calibrate(monitor);
      for (let t = 2_800; t <= 16_000; t += 400) {
        const at = t >= delayedAt ? t + 100 : t;
        expect(monitor.observe(t === 8_800 ? closed : narrow, at)).not.toBe(
          "narrow",
        );
      }
    }
  });

  it("tránh suy diễn khi nhắm hẳn mắt hoặc chỉ một mắt thay đổi", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    for (let t = 2_800; t <= 16_000; t += 400) {
      const sample =
        t < 8_000 ? { ...face, left: 0, right: 0 } : { ...face, left: 0.1 };
      expect(monitor.observe(sample, t)).toBe("ready");
    }
  });
  it.each(["missing", "lighting", "multiple"] as const)(
    "hủy thay đổi đang theo dõi khi tín hiệu là %s rồi lấy mốc mới",
    (kind) => {
      const monitor = new ComfortMonitor();
      calibrate(monitor);
      for (let t = 2_800; t < 6_800; t += 400)
        expect(monitor.observe(near, t)).toBe("ready");
      expect(monitor.observe({ kind }, 6_800)).toBe(kind);
      expect(monitor.observe(near, 7_200)).toBe("calibrating");
    },
  );
  it("không cộng dồn hai hiện tượng khác nhau, phân biệt nhiễu và đổi tư thế", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    for (let t = 2_800; t < 6_800; t += 400) monitor.observe(near, t);
    for (let t = 6_800; t < 18_800; t += 400)
      expect(monitor.observe({ ...face, tilt: 20 }, t)).toBe("ready");
    expect(monitor.observe({ ...face, tilt: 20 }, 18_800)).toBe("tilted");
    expect(monitor.observe(near, 19_200)).toBe("rest");
  });
  it("không nhắc đi nhắc lại cùng một tư thế dù kéo dài hơn 90 giây", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    for (let t = 2_800; t < 14_800; t += 400) monitor.observe(near, t);
    expect(monitor.observe(near, 14_800)).toBe("near");
    for (let t = 15_200; t <= 110_000; t += 400)
      expect(monitor.observe(near, t)).toBe(t < 19_800 ? "near" : "rest");
  });
  it("đặt lại khi ngắt quãng, xoay máy hoặc nhận số không hữu hạn", () => {
    for (const [sample, time, expected] of [
      [near, 6_400, "calibrating"],
      [{ ...near, aspect: 3 / 4 }, 2_800, "calibrating"],
      [{ ...near, left: NaN }, 2_800, "missing"],
      [{ ...near, right: Infinity }, 2_800, "missing"],
      [near, 2_400, "missing"],
    ] as const) {
      const monitor = new ComfortMonitor();
      calibrate(monitor);
      expect(monitor.observe(sample, time)).toBe(expected);
    }
  });
});
