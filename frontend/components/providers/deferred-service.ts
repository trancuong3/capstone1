import { getAbortReason, raceWithSignal } from "@/lib/api/cold-start-retry";
import { getApiActorGeneration } from "@/lib/api/read-cache";

type AsyncMethod = (...args: never[]) => Promise<unknown>;

// Service APIs take either a direct signal or an options object with a signal.
function requestSignal(args: readonly unknown[]): AbortSignal | undefined {
  for (const arg of args) {
    if (arg instanceof AbortSignal) return arg;
    if (
      arg &&
      typeof arg === "object" &&
      "signal" in arg &&
      arg.signal instanceof AbortSignal
    ) {
      return arg.signal;
    }
  }
}

/**
 * Load an async service on its first call, not when a screen reads context.
 * An explicit method list keeps feature checks and destructuring synchronous.
 * Require all methods (including optional capabilities) and reject sync APIs.
 */
export function deferService<
  Service extends { [K in keyof Service]: AsyncMethod },
  Method extends keyof Service,
>(
  load: () => Promise<Service>,
  methods: readonly Method[] &
    (Exclude<keyof Service, Method> extends never ? unknown : never),
): Service {
  let pending: Promise<Service> | undefined;
  let ready: Service | undefined;

  return Object.fromEntries(
    methods.map((method) => [
      method,
      async (...args: never[]) => {
        const signal = requestSignal(args);
        // An already-loaded chunk must respect cancellation too; do not invoke
        // an underlying read or mutation just because the import is warm.
        if (signal?.aborted) throw getAbortReason(signal);
        if (ready) return ready[method]!(...args);
        const actor = getApiActorGeneration();
        pending ??= load().catch((error) => {
          pending = undefined;
          throw error;
        });
        const service = await (signal
          ? raceWithSignal(pending, signal)
          : pending);
        if (signal?.aborted) throw getAbortReason(signal);
        // A chunk may arrive after sign-out. Never send the previous account's
        // arguments with the new account's credentials.
        if (actor !== getApiActorGeneration()) {
          throw new DOMException("Account changed", "AbortError");
        }
        ready = service;
        return service[method]!(...args);
      },
    ]),
  ) as Service;
}
