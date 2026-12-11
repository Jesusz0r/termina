import type { CatalogRow } from "./types.ts";

const OPENCODE_RECOMMENDED_ENDPOINTS: Record<string, string> = {
  "chat-completions": "/chat/completions",
  responses: "/responses",
  messages: "/messages",
  interactions: "/generateContent",
};

/** Filter non-chat entries (`decision`, `embedding`, `image`, `video`, etc.) while keeping minimal rows without `type`. */
export function openCodeCatalogAcceptsRow(row: CatalogRow): boolean {
  return row.type === undefined || row.type === "chat";
}

/** Map OpenCode `/models` `recommended_api` to the canonical endpoint selector used by provider protocol routing. */
export function openCodeCatalogEndpoints(row: CatalogRow): string[] | undefined {
  if (!row.recommendedApi) return undefined;
  const endpoint = OPENCODE_RECOMMENDED_ENDPOINTS[row.recommendedApi];
  return endpoint ? [endpoint] : undefined;
}
