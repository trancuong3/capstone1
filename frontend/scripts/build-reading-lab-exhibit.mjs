// Build an offline, synthetic-only exhibit from the product's actual pure functions.
// No private images, voices, API client, camera models or internet at runtime.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const destination = process.argv[2];
if (!destination || !destination.toLowerCase().endsWith(".html"))
  throw Error("Pass a new .html file path outside the source tree");
const file = (path) => new URL(path, import.meta.url);
const read = (path) =>
  readFileSync(file(path), "utf8").replaceAll("\r\n", "\n");
const hash = (code) => createHash("sha256").update(code).digest("hex");
function compile(path, digest) {
  const source = read(path);
  if (digest && hash(source) !== digest)
    throw Error(
      "Changed source for " + path + "; update the measurements first",
    );
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      removeComments: true,
    },
  }).outputText;
  if (/\brequire\s*\(/.test(js))
    throw Error("Browser demo must be self contained");
  return "(()=>{const exports={};" + js + "\nreturn exports;})()";
}

function exhibit(print, hum, comfort, voices, evidence) {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const buttonGroup = (selector, attribute, select) => {
    const buttons = [...document.querySelectorAll(selector)];
    for (const button of buttons)
      button.addEventListener("click", () => {
        for (const b of buttons)
          b.setAttribute("aria-pressed", String(b === button));
        select(button.dataset[attribute]);
      });
  };
  const messages = {
    paper: [
      "Con có thể bắt đầu trước khi máy nhận chữ.",
      "Nếu trang nhiều cột hoặc nét chữ quá nhỏ, ứng dụng cho bé chọn vùng bằng tay. Ảnh gốc không được dùng để chấm điểm.",
    ],
    sound: [
      "Giảm tiếng ù có thể giúp một số câu.",
      "Chỉ xử lý tiếng ù điện có tần số ổn định. Bộ lọc không tách được giọng người ngồi cạnh và không tự thay đổi cách chấm giọng địa phương.",
    ],
    evidence: [
      "Tập đọc trong cụm có thể giúp máy nghe ra chữ, nhưng cũng khiến máy đoán theo câu.",
      "Sau một lần gợi ý, ViRead cho bé đọc tiếp. Lượt có trợ giúp không được dùng để cộng lỗi hoặc xác nhận bé tự sửa.",
    ],
    rest: [
      "Một dấu hiệu riêng lẻ chưa đủ để kết luận.",
      "Bản mẫu không tạo lời nhắn thật. Hình ảnh từ camera không xác định được cận thị, loạn thị hay nguyên nhân bẩm sinh.",
    ],
  };
  const format = (n) => n.toLocaleString("vi-VN");
  let condition = "all";
  let position = "middle";
  function showTrials() {
    const row = evidence[position][condition];
    for (const key of ["single", "phrase", "other", "otherPhrase"]) {
      const { matched, n } = row[key];
      byId(key + "Count").textContent = format(matched) + " / " + format(n);
      byId(key + "Bar").style.width = (matched * 100) / n + "%";
    }
    byId("missingSyllable").textContent =
      format(row.omitted.matched) + " / " + format(row.omitted.n);
  }
  buttonGroup("#positionOptions button", "place", (value) => {
    position = value;
    showTrials();
  });
  byId("sceneNoise").onchange = (event) => {
    condition = event.target.value;
    showTrials();
  };
  showTrials();
  let current = "paper";
  const selectSection = (key) => {
    stopAudio();
    current = key;
    for (const name of Object.keys(messages))
      byId(name + "Panel").hidden = name !== key;
    byId("takeaway").textContent = messages[key][0];
    byId("why").textContent = messages[key][1];
  };
  const original = document.createElement("canvas");
  original.width = 1680;
  original.height = 1668;
  const pen = original.getContext("2d", { willReadFrequently: true });
  pen.scale(2, 2);
  const tint = pen.createLinearGradient(0, 0, 840, 834);
  tint.addColorStop(0, "#dccbad");
  tint.addColorStop(0.6, "#fffcf0");
  tint.addColorStop(1, "#fffdf4");
  pen.fillStyle = tint;
  pen.fillRect(0, 0, 840, 834);
  pen.translate(420, 417);
  pen.rotate((3.4 * Math.PI) / 180);
  pen.translate(-420, -417);
  pen.fillStyle = "#243c33";
  pen.font = "38px Arial, sans-serif";
  const story = [
    "Buổi sớm, bản nhỏ thức giấc.",
    "Mây mở cửa, hít một hơi thật sâu.",
    "Sương đọng trên từng chiếc lá.",
    "Bên suối, tiếng khèn ngân dài.",
    "Chú chim sẻ chuyền qua kẽ lá.",
    "Mây khẽ gọi em dậy cùng đi học.",
    "Hai chị em bước trên con dốc nhỏ.",
    "Nắng đã về tới sân trường.",
  ];
  story.forEach((sentence, index) =>
    pen.fillText(sentence, 65, 118 + index * 90, 710),
  );
  const probe = document.createElement("canvas");
  probe.width = 840;
  probe.height = 834;
  const preview = probe.getContext("2d", { willReadFrequently: true });
  preview.drawImage(original, 0, 0, 840, 834);
  const layout = print.findPaperLines(preview.getImageData(0, 0, 840, 834));
  const page = byId("paper");
  const view = byId("focus");
  let index = 0,
    large = false;
  if (layout && layout.lines.length === story.length) {
    page.width = layout.width * 2;
    page.height = layout.height * 2;
    const p = page.getContext("2d");
    p.fillStyle = "#fffcef";
    p.fillRect(0, 0, page.width, page.height);
    p.translate(page.width / 2, page.height / 2);
    p.rotate(layout.angle);
    p.drawImage(original, -840, -834);
    const render = () => {
      const line = layout.lines[index];
      const parts = print.wrapPaperLine(line, large ? 8 : 13);
      const width = Math.max(...parts.map((x) => x.right - x.left));
      const height = line.bottom - line.top;
      view.width = width * 2;
      view.height = height * parts.length * 2;
      const ctx = view.getContext("2d");
      parts.forEach((part, i) => {
        const w = part.right - part.left;
        ctx.drawImage(
          page,
          part.left * 2,
          line.top * 2,
          w * 2,
          height * 2,
          0,
          i * height * 2,
          w * 2,
          height * 2,
        );
      });
      view.setAttribute("aria-label", story[index]);
      view.style.width =
        Math.round((width * (large ? 53 : 39)) / line.inkHeight) + "px";
      byId("frame").style.top = (100 * line.top) / layout.height + "%";
      byId("frame").style.height = (100 * height) / layout.height + "%";
      byId("position").textContent =
        "Dòng " + (index + 1) + " / " + layout.lines.length;
      byId("back").disabled = index === 0;
      byId("next").disabled = index + 1 === layout.lines.length;
      byId("next").textContent =
        index + 1 === layout.lines.length ? "Hết trang" : "Tiếp →";
    };
    function move(by) {
      index = Math.max(0, Math.min(index + by, layout.lines.length - 1));
      render();
    }
    byId("back").onclick = () => move(-1);
    byId("next").onclick = () => move(1);
    byId("zoom").onclick = (event) => {
      large = !large;
      event.currentTarget.setAttribute("aria-pressed", String(large));
      event.currentTarget.textContent = large ? "Cỡ thường" : "Phóng to";
      render();
    };
    byId("pageTarget").onclick = (event) => {
      if (event.detail === 0) return move(1);
      const rect = event.currentTarget.getBoundingClientRect();
      const y = ((event.clientY - rect.top) / rect.height) * layout.height;
      const distances = layout.lines.map((l) =>
        Math.abs((l.top + l.bottom) / 2 - y),
      );
      index = distances.indexOf(Math.min(...distances));
      render();
    };
    document.addEventListener("keydown", (event) => {
      if (
        current !== "paper" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.repeat
      )
        return;
      if (["ArrowUp", "ArrowDown"].includes(event.key)) {
        event.preventDefault();
        move(event.key === "ArrowDown" ? 1 : -1);
      }
    });
    render();
  } else {
    page.width = original.width;
    page.height = original.height;
    page.getContext("2d").drawImage(original, 0, 0);
    byId("viewer").textContent =
      "Trang mẫu chưa tách rõ. Hãy xem trọn ảnh ở bên.";
    byId("position").textContent = "Ảnh gốc";
    byId("frame").hidden = true;
    for (const key of ["back", "next", "zoom", "pageTarget"])
      byId(key).disabled = true;
  }
  let mode = "near",
    continuous = false;
  function update() {
    const state = comfort.compareComfortEpisodes(mode, continuous);
    const timeline = byId("timeline");
    timeline.replaceChildren();
    for (const item of state.checkpoints) {
      const column = document.createElement("div");
      column.className = "episode" + (item.prompted ? " active" : "");
      const time = document.createElement("small");
      time.textContent = "Giây " + item.seconds;
      const label = document.createElement("b");
      label.textContent = item.prompted ? "Nhắc nhẹ" : "Không nhắc";
      column.append(time, label);
      timeline.append(column);
    }
    byId("noteTitle").textContent = state.note
      ? "Có lời nhắn cho ba mẹ"
      : "Chưa tạo lời nhắn";
    byId("noteBody").textContent = state.note
      ? (state.note === "near"
          ? "Con nhiều lần ghé gần hơn so với lúc đầu."
          : "Có vài lúc con dường như nheo mắt khi đọc.") +
        " Ba mẹ thử hỏi con xem chữ đã đủ to và ánh sáng đã dễ chịu chưa nhé."
      : continuous
        ? "Một lần kéo dài chỉ được tính một lần."
        : mode === "tilted"
          ? "Chỉ nhắc tư thế. Nghiêng đầu không được cộng vào lời nhắn."
          : mode === "down"
            ? "Khi cúi đọc, góc đầu làm thay đổi độ mở của mí. ViRead tạm bỏ nhận xét về mí mắt."
            : "Chớp mắt hoặc hình ảnh chưa đủ rõ đều không được tính.";
  }
  buttonGroup("#modes button", "mode", (v) => {
    mode = v;
    update();
  });
  buttonGroup("#repeat button", "repeat", (v) => {
    continuous = v === "1";
    update();
  });
  update();
  let audio = null,
    source = null,
    buffers = [],
    playId = 0;
  const status = byId("listenState");
  function stopAudio() {
    playId++;
    if (source) {
      source.onended = null;
      source.stop();
      source.disconnect();
      source = null;
    }
    for (const b of document.querySelectorAll("[data-play]"))
      b.textContent = b.dataset.play === "0" ? "▶ Nghe gốc" : "▶ Nghe sau lọc";
  }
  function draw(signal, k) {
    const canvas = byId("wave" + k),
      c = canvas.getContext("2d");
    const w = canvas.width,
      h = canvas.height;
    const gain = voice ? 1.4 : 3.1;
    c.clearRect(0, 0, w, h);
    c.strokeStyle = "#6b988e";
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(0, h / 2);
    c.lineTo(w, h / 2);
    c.stroke();
    c.strokeStyle = k === 0 ? "#ffe294" : "#89eacb";
    c.lineWidth = 1.4;
    c.beginPath();
    for (let i = 0; i < w; i++) {
      const start = Math.floor((i * signal.length) / w),
        end = Math.ceil(((i + 1) * signal.length) / w);
      let lo = 1,
        hi = -1;
      for (let p = start; p < end; p++) {
        lo = Math.min(lo, signal[p]);
        hi = Math.max(hi, signal[p]);
      }
      c.moveTo(i, h * (0.5 - lo * gain));
      c.lineTo(i, h * (0.5 - hi * gain));
    }
    c.stroke();
  }
  let voice = null,
    currentHz = 50,
    request = 0;
  const playButtons = document.querySelectorAll("[data-play]");
  async function selectVoice(key) {
    const id = ++request;
    stopAudio();
    voice = null;
    if (key === "notes") {
      for (const button of playButtons) button.disabled = false;
      synth(currentHz);
      return;
    }
    for (const button of playButtons) button.disabled = true;
    status.textContent = "Đang mở giọng mẫu trên máy…";
    try {
      const bytes = Uint8Array.from(atob(voices[key]), (v) => v.charCodeAt(0));
      const decoder = new OfflineAudioContext(1, 16000, 16000);
      const data = await decoder.decodeAudioData(bytes.buffer);
      if (id !== request) return;
      if (data.sampleRate !== 16000 || data.duration < 1 || data.duration > 15)
        throw Error("Unexpected sample");
      const sample = data.getChannelData(0);
      let peak = 0.001;
      for (const v of sample) peak = Math.max(peak, Math.abs(v));
      voice = Float32Array.from(sample, (v) => (v * 0.235) / peak);
      synth(currentHz);
    } catch {
      if (id !== request) return;
      document.querySelector('[data-voice="notes"]').click();
      status.textContent =
        "Trình duyệt chưa mở được giọng mẫu. Dùng giai điệu để thử nhé.";
    } finally {
      if (id === request)
        for (const button of playButtons) button.disabled = false;
    }
  }
  buttonGroup("#voice button", "voice", selectVoice);
  function synth(hz) {
    currentHz = hz;
    stopAudio();
    const before = Float32Array.from(
      { length: voice?.length ?? 32000 },
      (_, i) => {
        const t = i / 16000,
          cycle = t * 2 * Math.PI;
        const f = [440, 554.37, 659.25, 493.88][Math.floor(2 * t)];
        const env = Math.sin(Math.PI * ((t * 2) % 1)) ** 2;
        const melody = voice ? voice[i] : 0.044 * env * Math.sin(f * cycle);
        return (
          melody +
          (hz
            ? 0.066 * Math.sin(hz * cycle + 0.15) +
              0.026 * Math.sin(2 * hz * cycle + 0.17) +
              0.014 * Math.sin(3 * hz * cycle + 0.11)
            : 0)
        );
      },
    );
    const after = before.slice(),
      count = hum.reduceSteadyHum16k(after);
    buffers = [before, after];
    draw(before, 0);
    draw(after, 1);
    status.textContent = count
      ? "Đã giảm " + count + " thành phần âm ổn định trên bản sao."
      : "Không phát hiện tiếng ù đủ rõ. Giữ nguyên âm gốc.";
  }
  buttonGroup("#freq button", "hz", (v) => synth(Number(v)));
  for (const b of document.querySelectorAll("[data-play]"))
    b.onclick = async () => {
      const stopping = b.textContent === "Dừng";
      stopAudio();
      if (stopping) return;
      const id = playId;
      try {
        audio ??= new AudioContext();
        await audio.resume();
        if (id !== playId || document.hidden || current !== "sound") return;
        const pcm = buffers[Number(b.dataset.play)];
        const buffer = audio.createBuffer(1, pcm.length, 16000);
        const output = buffer.getChannelData(0);
        for (let i = 0; i < pcm.length; i++)
          output[i] = pcm[i] * Math.min(1, i / 250, (pcm.length - 1 - i) / 250);
        source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.destination);
        b.textContent = "Dừng";
        source.onended = () => {
          if (id === playId) {
            source.disconnect();
            source = null;
            stopAudio();
          }
        };
        source.start();
      } catch {
        stopAudio();
        status.textContent =
          "Máy này chưa phát được âm. Bạn vẫn có thể so hai hình sóng.";
      }
    };
  synth(50);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopAudio();
  });
  window.addEventListener("pagehide", stopAudio);
  buttonGroup("nav button", "section", selectSection);
  selectSection("paper");
}

const report = JSON.parse(
  read("../../docs/research/viread-reading-lab/steady-hum.json"),
);
const validation = report.controller.holdout;
const metrics = validation.methods.hum;
const printReport = JSON.parse(
  read("../../docs/research/viread-reading-lab/paper-lines.json"),
);
const totals = (target, field) =>
  Object.values(printReport.validation.groups)
    .filter((group) => group.target === target)
    .reduce((n, group) => n + group[field], 0);
const linePages = totals("lines", "pages");
const lineComplete = totals("lines", "complete");
const lineManual = totals("lines", "manual");
if (
  !lineComplete ||
  linePages !== lineComplete + lineManual ||
  ["wrong_count", "clipped_rows", "split_words"].some(
    (field) => totals("lines", field) !== 0,
  )
) {
  throw Error(
    "Revisit the explanation of automatic lines before shipping this exhibit",
  );
}
const study = (name) =>
  JSON.parse(read("../../docs/research/viread-reading-lab/" + name + ".json"));
const photos = study("ocr-book-photos");
const validationPhotos = photos.lighting.even.photos;
const dense = study("ocr-shadows").confirmation.all;
const video = study("camera-video");
const cameraA = video.first.adaptive.combined;
const cameraB = video.second.adaptive.combined;
const speech = Object.fromEntries(
  ["middle", "edges"].map((position) => {
    const result = study("speech-context-" + position);
    const conditions = Object.entries({
      all: result.all,
      ...result.byNoise,
    }).map(([key, group]) => {
      const metrics = {};
      for (const role of [
        "single",
        "phrase",
        "other",
        "otherPhrase",
        "omitted",
      ]) {
        const { matched, n } = group.roles[role];
        if (
          !Number.isInteger(n) ||
          n <= 0 ||
          !Number.isInteger(matched) ||
          matched < 0 ||
          matched > n
        )
          throw Error("Invalid speech result");
        metrics[role] = { matched, n };
      }
      return [key, metrics];
    });
    return [position, Object.fromEntries(conditions)];
  }),
);
const exhibitNumbers = {
  PHOTO_TOTAL: validationPhotos.total,
  PHOTO_BEFORE: validationPhotos.before_matched,
  PHOTO_AFTER: validationPhotos.after_matched,
  PHOTOS: validationPhotos.views,
  OLD_GAP: photos.responsiveness.photos[0].gap.p50,
  NEW_GAP: photos.responsiveness.photos[1].gap.p50,
  PREP_OLD: photos.responsiveness.photos[0].ms.p50,
  PREP_NEW: photos.responsiveness.photos[1].ms.p50,
  DENSE_BEFORE: dense.before.char_errors,
  DENSE_AFTER: dense.after.char_errors,
  DENSE_WORSE: dense.worse,
  BLINK_FRAMES: cameraA.blink + cameraB.blink,
  BLINK_ALERTS: cameraA.narrowDuringBlink + cameraB.narrowDuringBlink,
  EYE_ALERTS: cameraA.prompts.narrow + cameraB.prompts.narrow,
  OCCLUDED: cameraA.hidden + cameraB.hidden,
  OCCLUDED_ACCEPTED: cameraA.hiddenAccepted + cameraB.hiddenAccepted,
  USABLE: cameraA.usable + cameraB.usable,
  VISIBLE: cameraA.visible + cameraB.visible,
};
const script =
  "(" +
  exhibit.toString() +
  ")(" +
  compile(
    "../lib/reading/paper-lines.ts",
    printReport.validation.detector_sha256,
  ) +
  "," +
  compile(
    "../lib/reading/steady-hum.ts",
    validation.design.sha256["steady-hum.ts"],
  ) +
  "," +
  compile("../lib/reading-lab/comfort-monitor.ts") +
  "," +
  JSON.stringify(
    Object.fromEntries(
      Object.entries({
        north: "local_north_truc_ly__female",
        central: "local_central_ngoc_tran__female",
        south: "local_south_my_duyen__female",
      }).map(([region, name]) => [
        region,
        readFileSync(
          file("../public/audio/voice-previews/" + name + ".mp3"),
        ).toString("base64"),
      ]),
    ),
  ) +
  "," +
  JSON.stringify(speech) +
  ");";
if (/<\/script/iu.test(script)) throw Error("Unexpected script terminator");
const html = read("./reading-lab-exhibit.html")
  .replace(/__([A-Z_]+)__/gu, (whole, key) =>
    Object.hasOwn(exhibitNumbers, key)
      ? exhibitNumbers[key].toLocaleString("vi-VN")
      : whole,
  )
  .replace("__LINE_PAGES__", linePages)
  .replace("__LINE_OK__", lineComplete)
  .replace("__LINE_SKIP__", lineManual)
  .replace("__HARD_SKIP__", totals("manual", "manual"))
  .replace("__HARD_PAGES__", totals("manual", "pages"))
  .replace(
    "__BEFORE__",
    validation.methods.original.all.errors.toLocaleString("vi-VN"),
  )
  .replace("__AFTER__", metrics.all.errors.toLocaleString("vi-VN"))
  .replace("__BETTER__", metrics.all.better)
  .replace("__WORSE__", metrics.all.worse)
  .replace("__LOW_ORIG__", validation.methods.original.groups.mains50.errors)
  .replace("__LOW_FILTER__", metrics.groups.mains50.errors)
  .replace(
    "__INTERVAL__",
    metrics.vs_original.paired_prompt_ci95_pp
      .map((n) => n.toLocaleString("vi-VN", { maximumFractionDigits: 4 }))
      .join(" đến "),
  )
  .replace(
    "__OWL__",
    readFileSync(file("../public/images/reading-owl.webp")).toString("base64"),
  )
  .replace("__SCRIPT__", () => script);
if (/__[A-Z_]+__/u.test(html)) throw Error("Unresolved offline study value");
writeFileSync(resolve(destination), html, { flag: "wx" });
console.log("Created offline exhibit, bytes:", Buffer.byteLength(html));
