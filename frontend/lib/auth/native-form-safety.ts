/** Native form submits must never put credential fields into a URL. The fallback
 * discards POST bodies; actual authentication only runs after client hydration. */
export const AUTH_NATIVE_SUBMIT_PATH = "/api/auth/unhydrated";
