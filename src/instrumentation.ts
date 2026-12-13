import { log } from "@/lib/log";

/**
 * Every uncaught server error becomes one structured log line: the route, the method and Next's
 * digest (the same id the error page shows), never the message, which could quote a record.
 */
export function onRequestError(err: unknown, request: { path: string; method: string }, context: { routePath: string; routeType: string }) {
  const digest = typeof err === "object" && err !== null && "digest" in err ? String((err as { digest?: unknown }).digest ?? "") : "";
  const kind = err instanceof Error ? err.constructor.name : typeof err;
  log.error("request.error", { route: context.routePath, routeType: context.routeType, method: request.method, digest, kind });
}
