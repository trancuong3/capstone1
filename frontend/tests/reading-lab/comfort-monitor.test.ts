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
  it.each(["near", "tilted", "narrow"] as const)(
    "%s cần 4 giây liên tục, nghỉ rồi mới được nhắc lại",
    (mode) => {
      expect(simulateComfort(mode, "start")).toBe("ready");
      expect(simulateComfort(mode, "held")).toBe(mode);
      expect(simulateComfort(mode, "repeat")).toBe("rest");
      expect(simulateComfort(mode, "later")).toBe(mode);
    },
  );
  it.each(["multiple", "lighting", "blink"] as const)(
    "%s không tạo lời nhắc trong bất kỳ khoảng thử nào",
    (mode) => {
      for (const moment of ["start", "held", "repeat", "later"] as const) {
        expect(simulateComfort(mode, moment)).toBe(
          mode === "blink" ? "ready" : mode,
        );
      }
    },
  );
  it("không dùng kích thước mặt chung cho mọi người", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor, near);
    for (let t = 2_800; t <= 9_600; t += 400)
      expect(monitor.observe(near, t)).toBe("ready");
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
    for (let t = 6_800; t < 10_800; t += 400)
      expect(monitor.observe({ ...face, tilt: 20 }, t)).toBe("ready");
    expect(monitor.observe({ ...face, tilt: 20 }, 10_800)).toBe("tilted");
    expect(monitor.observe(near, 11_200)).toBe("rest");
  });
  it("không nhắc đi nhắc lại cùng một tư thế dù kéo dài hơn 90 giây", () => {
    const monitor = new ComfortMonitor();
    calibrate(monitor);
    for (let t = 2_800; t < 6_800; t += 400) monitor.observe(near, t);
    expect(monitor.observe(near, 6_800)).toBe("near");
    for (let t = 7_200; t <= 110_000; t += 400)
      expect(monitor.observe(near, t)).toBe(t < 11_800 ? "near" : "rest");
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
