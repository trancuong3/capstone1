import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const frontendDirectory = resolve(scriptDirectory, "..");
const nextCli = resolve(frontendDirectory, "node_modules/next/dist/bin/next");
const forwardedArgs = process.argv.slice(2);
const hasExplicitPort = forwardedArgs.some(
  (arg, index) =>
    arg === "--port" ||
    (arg === "-p" && index < forwardedArgs.length - 1) ||
    arg.startsWith("--port=") ||
    arg.startsWith("-p="),
);
if (!hasExplicitPort) forwardedArgs.push("--port", "3000");

// A fresh checkout has no ignored vision binaries. Prepare both local views
// alongside the dev server, without delaying the book or opening a sensor.
const vision = spawn(
  process.execPath,
  ["scripts/prepare-reading-lab-vision.mjs", "--reader", "--also-lab"],
  { cwd: frontendDirectory, stdio: "inherit", windowsHide: true },
);
vision.once("error", () => {
  console.warn("Chưa chuẩn bị được camera. ViRead vẫn mở được bài đọc.");
});
vision.once("exit", (code) => {
  if (code)
    console.warn(
      "Camera chưa sẵn sàng. Có thể thử lại bằng npm run comfort:prepare.",
    );
});

// Browsers share localhost cookies across ports. Give next dev room for
// those cookies without changing production or overriding a user's limit.
const nodeOptions = process.env.NODE_OPTIONS ?? "";
const hasHeaderLimit = /(?:^|\s)--max[-_]http[-_]header[-_]size(?:=|\s)/.test(
  nodeOptions,
);
const child = spawn(process.execPath, [nextCli, "dev", ...forwardedArgs], {
  cwd: frontendDirectory,
  stdio: "inherit",
  env: {
    ...process.env,
    NODE_OPTIONS: hasHeaderLimit
      ? nodeOptions
      : `${nodeOptions} --max-http-header-size=65536`.trim(),
    ...(!hasExplicitPort ? { PORT: "3000" } : {}),
  },
});

let shuttingDown = false;
function forwardSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (child.exitCode === null && !child.killed) child.kill(signal);
}
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.once("error", (error) => {
  console.error("Không khởi động được Next.js:", error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  if (vision.exitCode === null && !vision.killed) vision.kill();
  process.exitCode = signal === "SIGINT" ? 130 : signal ? 1 : (code ?? 1);
});
