/**
 * Dedicated module worker. Only derived ratios leave this worker. All frames
 * are transferred in, used once, closed and never posted back to the page.
 */
const local = (name) => new URL(name, import.meta.url).href;
const model = local("face_landmarker.task");
const wasm = local("wasm/vision_wasm_module_internal.wasm");
let detector;
let loading = true;
let lightProbe;
const nativeFetch = self.fetch.bind(self);

// The pinned vision SDK includes a usage-log client. It must not reach the
// network, even on startup. Permit only the two GETs needed for initialization.
// No custom headers, referrer, credentials, query strings or redirects.
self.fetch = async (input, options) => {
  const request = new Request(input, options);
  if (
    !loading ||
    request.method !== "GET" ||
    ![model, wasm].includes(request.url)
  )
    throw new Error("Only local model assets can be fetched");
  return nativeFetch(request.url, {
    mode: "same-origin",
    method: "GET",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
};
// A failed WASM request must not activate the SDK's alternate XHR path.
Object.defineProperty(self, "XMLHttpRequest", { value: undefined });

async function start() {
  const { FaceLandmarker } = await import(local("vision_bundle.mjs"));
  const response = await self.fetch(model);
  if (!response.ok) throw new Error("Model unavailable");
  detector = await FaceLandmarker.createFromOptions(
    {
      wasmLoaderPath: local("wasm/vision_wasm_module_internal.js"),
      wasmBinaryPath: wasm,
      crossOriginStorage: false,
    },
    {
      baseOptions: {
        modelAssetBuffer: new Uint8Array(await response.arrayBuffer()),
        delegate: "CPU",
      },
      runningMode: "VIDEO",
      numFaces: 2,
      outputFacialTransformationMatrixes: false,
      outputFaceBlendshapes: false,
    },
  );
  loading = false;
  lightProbe = new OffscreenCanvas(24, 18).getContext("2d", {
    willReadFrequently: true,
    alpha: false,
  });
  if (!lightProbe) throw new Error("Cannot check image quality");
  self.postMessage({ type: "ready" });
}

function measure(frame, time) {
  lightProbe.drawImage(frame, 0, 0, 24, 18);
  const data = lightProbe.getImageData(0, 0, 24, 18).data;
  lightProbe.clearRect(0, 0, 24, 18);
  let total = 0;
  for (let i = 0; i < data.length; i += 4)
    total += (data[i] + 2 * data[i + 1] + data[i + 2]) / 4;
  const mean = total / (data.length / 4);
  if (mean < 35 || mean > 236) return { kind: "lighting" };

  const faces = detector.detectForVideo(frame, time).faceLandmarks;
  if (faces.length > 1) return { kind: "multiple" };
  if (faces.length !== 1) return { kind: "missing" };
  const points = faces[0];
  const cornerA = points[33];
  const cornerB = points[263];
  const nose = points[1];
  if (
    [cornerA, cornerB, nose, points[10], points[152]].some(
      (p) => !p || p.x < 0.01 || p.x > 0.99 || p.y < 0.01 || p.y > 0.99,
    )
  )
    return { kind: "missing" };

  const distance = (a, b) =>
    Math.hypot(
      (points[a].x - points[b].x) * frame.width,
      (points[a].y - points[b].y) * frame.height,
    );
  const span = distance(33, 263);
  const tilt = Math.atan2(
    (cornerB.y - cornerA.y) * frame.height,
    (cornerB.x - cornerA.x) * frame.width,
  );
  // A large yaw distorts both the apparent scale and eyelid opening.
  const lateralOffset = Math.abs(
    (nose.x - (cornerA.x + cornerB.x) / 2) * frame.width * Math.cos(tilt) +
      (nose.y - (cornerA.y + cornerB.y) / 2) * frame.height * Math.sin(tilt),
  );
  if (span < 40 || lateralOffset > 0.23 * span || Math.abs(tilt) > 0.68)
    return { kind: "missing" };
  return {
    kind: "face",
    scale: span / frame.width,
    tilt: (tilt * 180) / Math.PI,
    left: distance(159, 145) / distance(33, 133),
    right: distance(386, 374) / distance(362, 263),
    aspect: frame.width / frame.height,
  };
}

self.onmessage = ({ data }) => {
  if (data.type !== "frame") return;
  try {
    self.postMessage({
      type: "sample",
      sample: measure(data.frame, data.time),
    });
  } catch {
    self.postMessage({ type: "unavailable" });
  } finally {
    data.frame.close();
  }
};

start().catch(() => {
  loading = false;
  self.postMessage({ type: "unavailable" });
});
