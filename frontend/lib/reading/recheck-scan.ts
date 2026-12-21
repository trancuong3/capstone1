import { getScanPageOcrJob } from "@/lib/api/page-match-service";
import { watchReviewReturn } from "@/lib/reading/recheck-open-book";
import { scanVerdict } from "@/lib/reading/scan-verdict";

// The page content, photo and edit never leave the initiating tab through
// this channel. A message can only close an already open copy.
function edits(owner: string) {
  try {
    return new BroadcastChannel("viread:scan-dispute:" + owner);
  } catch {
    // WebViews with no BroadcastChannel still check the server on return.
    return null;
  }
}

export function disputeScan(owner: string, job: string) {
  const channel = edits(owner);
  try {
    channel?.postMessage(job);
  } catch {
    // A blocked channel must never prevent the parent submitting the edit.
  } finally {
    channel?.close();
  }
}

export function watchReviewedScan(
  owner: string,
  job: string,
  text: string,
  child: string | null | undefined,
  book: string | null | undefined,
  onWithdrawn: () => void,
) {
  const channel = edits(owner);
  let active = true;
  const withdraw = () => {
    if (!active) return;
    stop();
    onWithdrawn();
  };
  const detach = watchReviewReturn(async (signal) => {
    const fresh = await getScanPageOcrJob(job, signal);
    return (
      fresh.job_id !== job ||
      fresh.status !== "SUCCEEDED" ||
      (fresh.child_id ?? null) !== (child ?? null) ||
      (fresh.book_id ?? null) !== (book ?? null) ||
      fresh.result?.scan_job_id !== job ||
      scanVerdict(fresh.result) !== "read" ||
      fresh.result.ocr_text.normalize("NFC") !== text.normalize("NFC")
    );
  }, withdraw);
  if (channel)
    channel.onmessage = (event) => {
      if (event.data === job) withdraw();
    };
  function stop() {
    if (!active) return;
    active = false;
    channel?.close();
    detach();
  }
  return stop;
}
