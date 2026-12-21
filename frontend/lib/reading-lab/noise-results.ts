// Only aggregate counters are shipped to the dev-only lab. The fixture test
// compares every number with the machine-readable, paired reference report.
export const NOISE_GROUPS = [
  ["all", "Tất cả lượt thử", 8112],
  ["clean", "Không thêm ồn", 1352],
  ["DKITCHEN", "Trong bếp", 1352],
  ["NRIVER", "Bên bờ sông", 1352],
  ["OHALLWAY", "Hành lang", 1352],
  ["PCAFETER", "Quán ăn đông người", 1352],
  ["STRAFFIC", "Ngoài đường", 1352],
  ["0dB", "Giọng và nền ngang mức · 0 dB", 3388],
  ["10dB", "Giọng lớn hơn nền · 10 dB", 3372],
] as const;

// Count clips with at least 90 ms of positive activity. The last column
// deliberately plays a non-reader to expose the limits of any VAD.
export const ACTIVITY_ROWS = [
  ["band_meter", "ViRead hiện tại", 182, 360, 16, 16],
  ["webrtc_2", "WebRTC · 2", 75, 358, 16, 16],
  ["webrtc_3", "WebRTC · 3", 32, 299, 14, 16],
  ["earshot_0.5", "Earshot · 0,5", 69, 360, 16, 16],
  ["silero_0.2", "Silero · 0,2", 38, 360, 16, 16],
  ["silero_0.5", "Silero · 0,5", 9, 360, 16, 16],
] as const;

export const NOISE_TRIALS = [
  {
    id: "base",
    name: "Giữ âm gốc",
    config: "ViRead hiện tại",
    errors: [450, 59, 62, 87, 62, 114, 66, 238, 153],
  },
  {
    id: "dpdfnet2",
    name: "DPDFNet2",
    config: "12 dB + 25% gốc",
    errors: [445, 58, 61, 78, 63, 119, 66, 230, 157],
  },
  {
    id: "gtcrn",
    name: "GTCRN",
    config: "50% gốc",
    errors: [490, 58, 67, 90, 66, 132, 77, 269, 163],
  },
  {
    id: "rnnoise",
    name: "RNNoise",
    config: "50% gốc",
    errors: [467, 60, 67, 88, 61, 119, 72, 246, 161],
  },
  {
    id: "dfnet3",
    name: "DeepFilterNet3",
    config: "50% gốc",
    errors: [458, 59, 64, 85, 61, 114, 75, 238, 161],
  },
  {
    id: "wiener",
    name: "Wiener",
    config: "Tối đa 6 dB",
    errors: [453, 60, 68, 83, 64, 111, 67, 234, 159],
  },
  {
    id: "fast_tiny",
    name: "FastEnhancer Tiny",
    config: "Bản web, 50% gốc",
    errors: [476, 60, 66, 91, 64, 121, 74, 253, 163],
  },
  {
    id: "fast_base",
    name: "FastEnhancer Base",
    config: "Bản web, 50% gốc",
    errors: [479, 61, 65, 88, 61, 129, 75, 261, 157],
  },
  {
    id: "quality48",
    name: "GigaEdge",
    config: "Quality48 · thử bổ sung",
    errors: [560, 62, 74, 98, 69, 166, 91, 327, 171],
  },
] as const;

// Paired ViMD counts. The northern upland subset overlaps the broader sample.
// Never expose recordings, speaker keys, or transcripts to this page.
export const REGIONAL_TRIALS = [
  {
    id: "all",
    label: "Toàn bộ mẫu ViMD",
    clips: 189,
    units: 12249,
    original: 989,
    filtered: 984,
    interval: [-0.2875, 0.2016],
  },
  {
    id: "North_upland_2024",
    label: "Trung du và miền núi phía Bắc",
    clips: 42,
    units: 2656,
    original: 183,
    filtered: 170,
    interval: [-1.2461, 0.1535],
  },
] as const;
export const AGREEMENT = {
  identical_clips: 111,
  identical_with_errors: 96,
  flagged_emitted: 168,
  flagged_correct: 131,
  unflagged_total_errors: 910,
} as const;
export const PHONE_ORIENTATION = {
  count: 24,
  before_correct: 3,
  after_correct: 24,
  pages: 32,
  before_errors: 1700,
  after_errors: 8,
  chars: 2128,
} as const;

// Aggregates only. All counters below are checked against the frozen reports in docs.
export const PAGE_REPAIR = [
  {
    mode: "hybrid",
    id: "all",
    pages: 96,
    chars: 5940,
    errors: [328, 271],
    boxes: 1470,
    placed: [1086, 1237],
    better: 46,
    same: 43,
    worse: 7,
  },
  {
    mode: "hybrid",
    id: "faint",
    pages: 32,
    chars: 1980,
    errors: [104, 95],
    boxes: 490,
    placed: [371, 403],
    better: 9,
    same: 21,
    worse: 2,
  },
  {
    mode: "hybrid",
    id: "fold",
    pages: 32,
    chars: 1980,
    errors: [127, 98],
    boxes: 490,
    placed: [351, 407],
    better: 22,
    same: 7,
    worse: 3,
  },
  {
    mode: "hybrid",
    id: "oblique",
    pages: 32,
    chars: 1980,
    errors: [97, 78],
    boxes: 490,
    placed: [364, 427],
    better: 15,
    same: 15,
    worse: 2,
  },
  {
    mode: "fallback",
    id: "all",
    pages: 96,
    chars: 5940,
    errors: [468, 130],
    boxes: 1470,
    placed: [1090, 1384],
    better: 89,
    same: 6,
    worse: 1,
  },
  {
    mode: "fallback",
    id: "faint",
    pages: 32,
    chars: 1980,
    errors: [123, 39],
    boxes: 490,
    placed: [378, 462],
    better: 31,
    same: 1,
    worse: 0,
  },
  {
    mode: "fallback",
    id: "fold",
    pages: 32,
    chars: 1980,
    errors: [162, 39],
    boxes: 490,
    placed: [375, 469],
    better: 29,
    same: 2,
    worse: 1,
  },
  {
    mode: "fallback",
    id: "oblique",
    pages: 32,
    chars: 1980,
    errors: [183, 52],
    boxes: 490,
    placed: [337, 453],
    better: 29,
    same: 3,
    worse: 0,
  },
] as const;
export const PROMPT_READS = {
  middle: [
    { id: "all", n: 128, matched: [26, 106], variant: [14, 50], omitted: 0 },
    { id: "clean", n: 32, matched: [10, 27], variant: [5, 13], omitted: 0 },
    {
      id: "cafeteria10",
      n: 32,
      matched: [6, 28],
      variant: [4, 13],
      omitted: 0,
    },
    { id: "cafeteria0", n: 32, matched: [3, 24], variant: [1, 12], omitted: 0 },
    { id: "hum0", n: 32, matched: [7, 27], variant: [4, 12], omitted: 0 },
  ],
  edges: [
    { id: "all", n: 128, matched: [40, 101], variant: [12, 62], omitted: 0 },
    { id: "clean", n: 32, matched: [10, 27], variant: [4, 15], omitted: 0 },
    {
      id: "cafeteria10",
      n: 32,
      matched: [11, 27],
      variant: [3, 18],
      omitted: 0,
    },
    { id: "cafeteria0", n: 32, matched: [6, 19], variant: [2, 13], omitted: 0 },
    { id: "hum0", n: 32, matched: [13, 28], variant: [3, 16], omitted: 0 },
  ],
} as const;
export const CAMERA_FRAMING = {
  positive: 24,
  prompted: [16, 24],
  control: 112,
  unexpected: [0, 0],
  frames: 3264,
} as const;

/** MDPBench subset. Contiguous triples measure coverage, not precision. */
export const BOOK_PHOTOS = {
  even: {
    views: 18,
    pages: 6,
    selected: 15,
    matched: [650, 1051],
    total: 3090,
    marked: [645, 1044],
    markedTotal: 3060,
    better: 10,
    same: 8,
    worse: 0,
    unscored: 3,
    emitted: [4565, 5416],
  },
  odd: {
    views: 27,
    pages: 9,
    selected: 22,
    matched: [893, 1100],
    total: 2316,
    marked: [892, 1096],
    markedTotal: 2310,
    better: 14,
    same: 12,
    worse: 1,
    unscored: 3,
    emitted: [5680, 5926],
  },
} as const;
export const PHOTO_WAIT = {
  views: 45,
  gap: [187.1, 18.1],
  preparation: [350.8, 348.7],
} as const;
export const CAMERA_VIDEO = {
  first: { visible: 3456, usable: [2064, 3299] },
  second: { visible: 2474, usable: [2409, 2450] },
  blinkFrames: 314,
  narrowDuringBlink: 0,
  prompts: 0,
  notes: 0,
  hidden: 6,
  hiddenAccepted: 4,
  motion: { prompted: 14, sustained: 16, controlsWithPrompt: 0, controls: 64 },
} as const;
