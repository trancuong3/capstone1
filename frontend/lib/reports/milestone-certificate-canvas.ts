export interface MilestoneCertificateInput {
  readonly brandLabel: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly awardedToLabel: string;
  readonly childName: string;
  readonly gradeLabel: string;
  readonly achievementLine: string;
  readonly statsLine: string;
  readonly issuedDateLabel: string;
  readonly encouragementFooter: string;
  readonly fileNameSlug?: string;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const words = text.normalize("NFC").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i += 1) {
    const candidate = `${current} ${words[i]!}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i]!;
    }
  }
  lines.push(current);
  return lines;
}

export function triggerPrintA4Report(): void {
  if (typeof window !== "undefined" && typeof window.print === "function") {
    window.print();
  }
}

// Vẽ giấy chứng nhận từ số liệu màn báo cáo đã kiểm tra. Thao tác tải ảnh diễn ra trên
// thiết bị và không tạo thêm phiên đọc.
export async function downloadMilestoneCertificatePng(
  input: MilestoneCertificateInput,
): Promise<boolean> {
  if (typeof document === "undefined") return false;
  const width = 1600;
  const height = 1131;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  // Some Windows serif fonts split Vietnamese tone marks from the base glyph.
  const fontFamily = 'system-ui, "Segoe UI", Arial, sans-serif';
  const drawLine = (text: string, y: number, maxWidth = width - 220) => {
    ctx.fillText(text.normalize("NFC"), width / 2, y, maxWidth);
  };

  // Warm parchment paper background
  ctx.fillStyle = "#fdfaf3";
  ctx.fillRect(0, 0, width, height);

  // Ornamental outer teal border & inner amber frame
  ctx.strokeStyle = "#0f766e";
  ctx.lineWidth = 10;
  ctx.strokeRect(42, 42, width - 84, height - 84);

  ctx.strokeStyle = "#d97706";
  ctx.lineWidth = 3;
  ctx.strokeRect(64, 64, width - 128, height - 128);

  // Top seal pill
  ctx.font = `700 24px ${fontFamily}`;
  const sealWidth = Math.min(
    width - 240,
    Math.max(
      380,
      Math.ceil(ctx.measureText(input.brandLabel.normalize("NFC")).width) + 56,
    ),
  );
  ctx.fillStyle = "#ecfdf5";
  ctx.fillRect((width - sealWidth) / 2, 108, sealWidth, 54);
  ctx.strokeStyle = "#0f766e";
  ctx.lineWidth = 2;
  ctx.strokeRect((width - sealWidth) / 2, 108, sealWidth, 54);

  ctx.fillStyle = "#0f766e";
  ctx.textAlign = "center";
  drawLine(input.brandLabel, 144, sealWidth - 56);

  // Main certificate heading
  ctx.fillStyle = "#16302b";
  ctx.font = `800 54px ${fontFamily}`;
  drawLine(input.heading, 250);

  ctx.fillStyle = "#526661";
  ctx.font = `600 26px ${fontFamily}`;
  drawLine(input.subtitle, 302);

  // Decorative divider
  ctx.strokeStyle = "#d97706";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(width / 2 - 220, 336);
  ctx.lineTo(width / 2 + 220, 336);
  ctx.stroke();

  // Awarded to label + Child Name
  ctx.fillStyle = "#526661";
  ctx.font = `600 26px ${fontFamily}`;
  drawLine(input.awardedToLabel, 405);

  ctx.fillStyle = "#0f766e";
  ctx.font = `800 68px ${fontFamily}`;
  drawLine(input.childName, 492);

  ctx.fillStyle = "#b45309";
  ctx.font = `700 28px ${fontFamily}`;
  drawLine(input.gradeLabel, 542);

  // Achievement highlight box
  ctx.fillStyle = "#fffbeb";
  ctx.fillRect(190, 590, width - 380, 210);
  ctx.strokeStyle = "#fcd34d";
  ctx.lineWidth = 2;
  ctx.strokeRect(190, 590, width - 380, 210);

  ctx.fillStyle = "#16302b";
  ctx.font = `700 32px ${fontFamily}`;
  const achievementLines = wrapCanvasText(
    ctx,
    input.achievementLine,
    width - 460,
  ).slice(0, 2);
  achievementLines.forEach((line, idx) => {
    drawLine(line, 655 + idx * 44, width - 460);
  });

  ctx.fillStyle = "#0f766e";
  ctx.font = `700 26px ${fontFamily}`;
  drawLine(input.statsLine, 762, width - 460);

  // Encouragement quote & date footer
  ctx.fillStyle = "#334e48";
  ctx.font = `italic 25px ${fontFamily}`;
  const footerLines = wrapCanvasText(
    ctx,
    input.encouragementFooter,
    width - 360,
  ).slice(0, 2);
  footerLines.forEach((line, idx) => {
    drawLine(line, 875 + idx * 36, width - 360);
  });

  ctx.fillStyle = "#526661";
  ctx.font = `600 22px ${fontFamily}`;
  drawLine(input.issuedDateLabel, 1005);

  const safeSlug =
    (input.fileNameSlug ?? input.childName)
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "viread";
  const downloadName = `viread-certificate-${safeSlug}.png`;

  const dataUrl = await new Promise<string | null>((resolve) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob && typeof URL.createObjectURL === "function") {
          resolve(URL.createObjectURL(blob));
          return;
        }
        try {
          resolve(canvas.toDataURL("image/png"));
        } catch {
          resolve(null);
        }
      }, "image/png");
      return;
    }
    try {
      resolve(canvas.toDataURL("image/png"));
    } catch {
      resolve(null);
    }
  });

  if (!dataUrl) return false;
  const anchor = document.createElement("a");
  anchor.href = dataUrl;
  anchor.download = downloadName;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  if (
    dataUrl.startsWith("blob:") &&
    typeof URL.revokeObjectURL === "function"
  ) {
    setTimeout(() => URL.revokeObjectURL(dataUrl), 1500);
  }
  return true;
}
