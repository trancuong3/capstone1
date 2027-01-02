import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAdminBookUploadSessionForTests,
  emptyAdminBookUploadSession,
  reconcileAdminBookUploadTaskFeed,
  getAdminBookUploadSession,
  hasRetryableAdminBookUploads,
  runAdminBookUpload,
} from "@/lib/admin/admin-book-upload-session";
import { createAdminPageService } from "@/lib/api/admin-page-service";
import {
  resetApiReadCacheForActorSwitch,
  setApiReadCacheActorScope,
} from "@/lib/api/read-cache";
import { createRevisionService } from "@/lib/api/revision-service";
import type { AdminPageUploadInputUI } from "@/types/admin";

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "test-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const book = "22222222-2222-4222-8222-222222222222";
const page = "33333333-3333-4333-8333-333333333333";
const actor = "synthetic-admin";
const accepted = {
  id: "job-one",
  status: "QUEUED",
  book_id: book,
  job_kind: "ADMIN_PAGE_UPLOAD",
  worker_online: true,
};
const documentJobs = {
  book_id: book,
  source_format: "PDF",
  total_source_pages: 1,
  queued_count: 1,
  job_ids: [accepted.id],
  jobs: [accepted],
  worker_online: true,
};
function entry(name: string): AdminPageUploadInputUI {
  const document = name.endsWith(".pdf");
  const mime = document ? "application/pdf" : "image/png";
  const file = new File(["fixture"], name, { type: mime });
  return {
    client_id: name,
    file_name: name,
    file,
    mime_type: mime,
    upload_kind: document ? "document" : "image",
    size_bytes: file.size,
  };
}

const requests: string[] = [];
const postCalls = () => requests.filter((call) => call.startsWith("POST "));
const service = () =>
  createAdminPageService({ pollIntervalMs: 1, maxPollAttempts: 1 });
const upload = (...files: string[]) =>
  runAdminBookUpload(book, service(), files.map(entry), [], actor);
const session = () => getAdminBookUploadSession(book, actor);
const missing = () => Response.json({ detail: "Not Found" }, { status: 404 });
let response: (url: string, method: string) => Response;

beforeEach(() => {
  requests.length = 0;
  setApiReadCacheActorScope(actor);
  response = (url, method) => {
    if (method === "POST" && url.endsWith("/jobs"))
      return Response.json(
        url.endsWith("/documents/jobs") ? documentJobs : accepted,
      );
    if (method === "GET" && url.endsWith("/pages")) return Response.json([]);
    return missing();
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      const method = init?.method ?? "GET";
      requests.push(method + " " + path);
      return response(path, method);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiReadCacheForActorSwitch();
  setApiReadCacheActorScope(null);
});

describe("admin uploads across asynchronous boundaries", () => {
  it("stops the remaining file list and discards late state after an account switch", async () => {
    response = () => {
      if (requests.length === 1) setApiReadCacheActorScope("second-admin");
      return Response.json({ ...accepted, worker_online: false });
    };
    await upload("first.png", "private-second.pdf");
    expect(requests).toEqual([
      "POST /books/admin/catalog/" + book + "/pages/jobs",
    ]);
    expect(session()).toEqual(emptyAdminBookUploadSession);
    expect(getAdminBookUploadSession(book, "second-admin")).toEqual(
      emptyAdminBookUploadSession,
    );
  });

  it("warns after a hard reload interrupts an unacknowledged upload without replaying the file", async () => {
    const uploader = service();
    let finish!: () => void;
    const uploadMock = vi.spyOn(uploader, "upload").mockImplementation(
      async () =>
        new Promise<[]>((resolve) => {
          finish = () => resolve([]);
        }),
    );
    const pending = runAdminBookUpload(
      book,
      uploader,
      [entry("synthetic-secret.pdf")],
      [],
      actor,
    );
    expect(session().busy).toBe(true);
    const persisted = Object.values(window.sessionStorage).join(" ");
    expect(persisted).toContain('"pending":true');
    expect(persisted).not.toContain("synthetic-secret.pdf");
    clearAdminBookUploadSessionForTests(book, actor, true);
    // On reload the real list may initially have no acknowledgement yet.
    reconcileAdminBookUploadTaskFeed(book, [], actor);
    expect(session().interruptedUpload).toBe(true);
    expect(session().progress).toEqual([]);
    expect(session().serverSettlementVersion).toBe(0);
    finish();
    await pending;
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(session().interruptedUpload).toBe(true);
  });

  it.each(["page.png", "book.pdf"])(
    "does not re-upload accepted %s when polling loses its endpoint",
    async (name) => {
      await upload(name);
      expect(
        requests.some(
          (path) => path.startsWith("GET ") && path.includes("ocr-jobs"),
        ),
      ).toBe(true);
      expect(postCalls()).toHaveLength(1);
      expect(session().progress).toMatchObject([
        { status: "QUEUED", ocr_job_ids: [accepted.id] },
      ]);
      expect(hasRetryableAdminBookUploads(book, actor)).toBe(false);
      expect(session().serverReceipts).toEqual([
        { id: accepted.id, source: "ocr_inference_job" },
      ]);
    },
  );

  it("stops polling an accepted job when the user signs out and back in", async () => {
    response = (url) => {
      if (url.endsWith("/pages/jobs")) {
        setTimeout(() => {
          resetApiReadCacheForActorSwitch();
          setApiReadCacheActorScope(null);
          setApiReadCacheActorScope(actor);
        }, 0);
        return Response.json(accepted);
      }
      return Response.json([]);
    };
    await runAdminBookUpload(
      book,
      createAdminPageService({ pollIntervalMs: 60, maxPollAttempts: 1 }),
      [entry("late.png"), entry("next.png")],
      [],
      actor,
    );
    expect(requests).toEqual([
      "POST /books/admin/catalog/" + book + "/pages/jobs",
    ]);
    expect(session()).toEqual(emptyAdminBookUploadSession);
  });

  it.each(["scan.png", "book.pdf"])(
    "does not offer resubmission of accepted %s after a refusal",
    async (name) => {
      response = (url, method) => {
        if (method === "POST")
          return Response.json(name.endsWith(".pdf") ? documentJobs : accepted);
        if (url.endsWith("/pages")) return Response.json([]);
        return Response.json({ detail: "No longer allowed" }, { status: 403 });
      };
      await upload(name);
      expect(postCalls()).toHaveLength(1);
      expect(session().progress[0].status).toBe("FAILED");
      expect(hasRetryableAdminBookUploads(book, actor)).toBe(false);
    },
  );

  it("never credits another task's success to the current file", async () => {
    response = (url, method) => {
      if (method === "POST") return Response.json(accepted);
      if (url.endsWith("/pages")) return Response.json([]);
      return Response.json({
        ...accepted,
        id: "different-job",
        status: "SUCCEEDED",
      });
    };
    await upload("scan.png");
    expect(session().progress[0].progress_percent).toBeLessThan(100);
    expect(session().progress[0].ocr_job_ids).toEqual([accepted.id]);
    expect(hasRetryableAdminBookUploads(book, actor)).toBe(false);
  });

  it.each([
    { ...accepted, id: "not-this-job", status: "SUCCEEDED" },
    { ...accepted, book_id: "another-book", status: "SUCCEEDED" },
  ])(
    "polls the requested PDF page when enqueue details do not belong to it ($id, $book_id)",
    async (wrong) => {
      response = (url, method) => {
        if (method === "POST")
          return Response.json({ ...documentJobs, jobs: [wrong] });
        if (url.endsWith("/pages")) return Response.json([]);
        return Response.json([accepted]);
      };
      await upload("scan.pdf");
      expect(requests).toContain(
        "GET /books/admin/catalog/" + book + "/ocr-jobs",
      );
      expect(session().progress[0].progress_percent).toBeLessThan(100);
      expect(session().progress[0].ocr_job_ids).toEqual([accepted.id]);
      expect(postCalls()).toHaveLength(1);
    },
  );

  it("never credits a different book's status in the batch queue", async () => {
    response = (url, method) => {
      if (method === "POST") return Response.json(documentJobs);
      if (url.endsWith("/pages")) return Response.json([]);
      return Response.json([
        { ...accepted, book_id: "another-book", status: "SUCCEEDED" },
      ]);
    };
    await upload("scan.pdf");
    expect(session().progress[0].progress_percent).toBeLessThan(100);
    expect(session().progress[0].ocr_job_ids).toEqual([accepted.id]);
  });

  it("keeps a server-confirmed file in the queue when the final page list fails", async () => {
    response = (url) =>
      url.endsWith("/pages/jobs") ? Response.json(accepted) : missing();
    await upload("pending.png");
    expect(session().progress).toMatchObject([
      { status: "QUEUED", ocr_job_ids: [accepted.id] },
    ]);
    expect(postCalls()).toHaveLength(1);
    expect(hasRetryableAdminBookUploads(book, actor)).toBe(false);
  });

  it("does not reprocess the same page a second time when looking up its new revision fails", async () => {
    response = (url) =>
      url.endsWith("/reprocess/jobs")
        ? Response.json({
            ...accepted,
            status: "SUCCEEDED",
            revision_id: "new-revision",
            page_id: page,
          })
        : missing();
    await expect(createRevisionService().reprocess(page)).rejects.toMatchObject(
      { status: 404 },
    );
    expect(postCalls()).toEqual([
      "POST /books/admin/pages/" + page + "/reprocess/jobs",
    ]);
  });

  it("never resends a replacement image to the old endpoint when only polling returns 404", async () => {
    const failure = await service()
      .replaceImageAndReprocess(page, entry("new.png").file)
      .catch((error) => error);
    expect(postCalls()).toEqual([
      "POST /books/admin/pages/" + page + "/reupload-ocr/jobs",
    ]);
    expect(failure).toMatchObject({
      kind: "ADMIN_OCR_JOB_QUEUED",
      job: { id: accepted.id },
    });
  });
});
