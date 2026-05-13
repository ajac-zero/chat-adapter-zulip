/**
 * Zulip markdown format conversion.
 *
 * Zulip's markdown dialect is close to CommonMark + GFM with a few
 * platform-specific extensions (`@**Name**` mentions, `#**stream**`
 * stream links, `:emoji_name:` emoji). Those extensions remain readable
 * as plain text in mdast, so the v1 converter delegates round-tripping
 * to the SDK's standard `parseMarkdown` / `stringifyMarkdown` helpers
 * and lets adapter callers reach for `{ raw: ... }` when they need
 * verbatim Zulip-specific syntax.
 *
 * @see https://zulip.com/help/format-your-message-using-markdown
 */

import {
  BaseFormatConverter,
  parseMarkdown,
  type Root,
  stringifyMarkdown,
} from "chat";

/** Maximum size of a single Zulip message body in bytes (server-side limit). */
export const ZULIP_MESSAGE_LIMIT = 10_000;

export class ZulipFormatConverter extends BaseFormatConverter {
  fromAst(ast: Root): string {
    return stringifyMarkdown(ast).trim();
  }

  toAst(text: string): Root {
    return parseMarkdown(text);
  }
}

/**
 * Truncate a rendered Zulip message to fit within the platform body
 * limit. Adds an ellipsis when truncated.
 */
export function truncateForZulip(
  text: string,
  limit: number = ZULIP_MESSAGE_LIMIT
): string {
  if (text.length <= limit) {
    return text;
  }
  const ellipsis = "…";
  return text.slice(0, Math.max(0, limit - ellipsis.length)) + ellipsis;
}
