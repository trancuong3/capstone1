/** Fail closed if a browser submits a credential form before React is ready.
 * Deliberately do not read, log, reflect, authenticate or redirect the body. */
export function POST(): Response {
  return new Response(
    "Trang chưa sẵn sàng. Vui lòng quay lại, tải lại trang và thử lại.",
    {
      status: 400,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}
