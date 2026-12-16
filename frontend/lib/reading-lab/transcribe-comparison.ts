// The decoder runs in a dedicated, disposable worker. Only PCM, rate and
// request ids reach it. The known words stay on the scoring side.
export const PREVIEW_TEXT =
  "Chào con, hôm nay cô trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.";

export interface ComparisonTrack {
  title: string;
  samples: Float32Array;
}
export interface Transcript {
  title: string;
  text: string;
  errors: number;
  count: number;
  elapsedMs: number;
}

function words(value: string) {
  return (
    value
      .normalize("NFC")
      .toLocaleLowerCase("vi-VN")
      .match(/[\p{L}\p{N}_]+/gu) ?? []
  );
}

/** Short Vietnamese teacher sentence, including tones and repeated syllables. */
export function editCount(text: string, reference = PREVIEW_TEXT) {
  const ref = words(reference);
  const hyp = words(text);
  const distance = Array.from({ length: ref.length + 1 }, (_, i) => i);
  for (let i = 0; i < hyp.length; i++) {
    let diagonal = distance[0];
    distance[0] = i + 1;
    for (let j = 1; j <= ref.length; j++) {
      const old = distance[j];
      distance[j] = Math.min(
        old + 1,
        distance[j - 1] + 1,
        diagonal + Number(ref[j - 1] !== hyp[i]),
      );
      diagonal = old;
    }
  }
  return { errors: distance[ref.length], count: ref.length };
}

export function transcribeTracks(
  tracks: ComparisonTrack[],
  signal: AbortSignal,
  onResult: (partial: Transcript[]) => void,
) {
  return new Promise<Transcript[]>((resolve, reject) => {
    if (
      signal.aborted ||
      !tracks.length ||
      tracks.length > 3 ||
      tracks.some((t) => !t.samples.length || t.samples.length > 240000)
    ) {
      reject(Error("Invalid sample"));
      return;
    }
    const worker = new Worker("/reading-lab-assets/noise/demo-transcribe.js");
    const output: Transcript[] = [];
    const timer = setTimeout(fail, 90000);
    let start = 0;
    function close() {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    function fail() {
      close();
      reject(Error("Local recognition unavailable"));
    }
    function next() {
      const samples = tracks[output.length].samples.slice();
      start = performance.now();
      try {
        worker.postMessage(
          {
            type: "transcribe",
            id: output.length + 1,
            samples,
            sampleRate: 16000,
            interim: false,
          },
          [samples.buffer],
        );
      } catch {
        fail();
      }
    }
    signal.addEventListener("abort", fail, { once: true });
    worker.onerror = (event) => {
      event.preventDefault();
      fail();
    };
    worker.onmessage = ({ data }) => {
      if (data?.type === "error") {
        fail();
        return;
      }
      if (data?.type !== "result" || data.id !== output.length + 1) return;
      if (typeof data.text !== "string" || data.text.length > 2048) {
        fail();
        return;
      }
      output.push({
        title: tracks[output.length].title,
        text: data.text,
        ...editCount(data.text),
        elapsedMs: Math.round(performance.now() - start),
      });
      onResult(output.slice());
      if (output.length < tracks.length) next();
      else {
        close();
        resolve(output);
      }
    };
    next();
  });
}
