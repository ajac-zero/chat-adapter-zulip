import { parseMarkdown } from "chat";
import { describe, expect, it } from "vitest";
import {
  truncateForZulip,
  ZULIP_MESSAGE_LIMIT,
  ZulipFormatConverter,
} from "./markdown";

describe("ZulipFormatConverter", () => {
  const converter = new ZulipFormatConverter();

  it("round-trips bold markdown", () => {
    const ast = parseMarkdown("Hello **world**");
    expect(converter.fromAst(ast)).toContain("**world**");
  });

  it("renders GFM tables", () => {
    const ast = parseMarkdown("| Name | Age |\n| ---- | --- |\n| Ada  | 36  |");
    const rendered = converter.fromAst(ast);
    expect(rendered).toContain("Name");
    expect(rendered).toContain("Ada");
    expect(rendered).toContain("|");
  });

  it("parses inbound zulip content as markdown", () => {
    const ast = converter.toAst("Hello **world**");
    expect(ast.type).toBe("root");
    expect(ast.children.length).toBeGreaterThan(0);
  });

  it("renders a PostableMessage with markdown via renderPostable", () => {
    const result = converter.renderPostable({ markdown: "**bold**" });
    expect(result).toContain("**bold**");
  });

  it("passes raw payloads through unchanged", () => {
    const result = converter.renderPostable({
      raw: "verbatim @**user** :tada:",
    });
    expect(result).toBe("verbatim @**user** :tada:");
  });
});

describe("truncateForZulip", () => {
  it("leaves short strings unchanged", () => {
    expect(truncateForZulip("hello")).toBe("hello");
  });

  it("truncates strings longer than the limit", () => {
    const long = "a".repeat(ZULIP_MESSAGE_LIMIT + 10);
    const truncated = truncateForZulip(long);
    expect(truncated.length).toBe(ZULIP_MESSAGE_LIMIT);
    expect(truncated.endsWith("…")).toBe(true);
  });

  it("respects an explicit limit override", () => {
    const result = truncateForZulip("123456", 4);
    expect(result).toBe("123…");
  });
});
