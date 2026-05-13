import { ValidationError } from "@chat-adapter/shared";
import type { ChatInstance, Logger, Message } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createZulipAdapter, ZulipAdapter } from "./index";
import type { ZulipMessage, ZulipWebhookPayload } from "./types";

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn().mockReturnThis(),
};

const mockFetch = vi.fn<typeof fetch>();

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMockChat(): ChatInstance {
  return {
    getLogger: vi.fn().mockReturnValue(mockLogger),
    getState: vi.fn(),
    getUserName: vi.fn().mockReturnValue("My Bot"),
    handleIncomingMessage: vi.fn().mockResolvedValue(undefined),
    processMessage: vi.fn(),
    processReaction: vi.fn(),
    processAction: vi.fn(),
    processOptionsLoad: vi.fn().mockResolvedValue(undefined),
    processModalClose: vi.fn(),
    processModalSubmit: vi.fn().mockResolvedValue(undefined),
    processSlashCommand: vi.fn(),
    processAssistantThreadStarted: vi.fn(),
    processAssistantContextChanged: vi.fn(),
    processAppHomeOpened: vi.fn(),
    processMemberJoinedChannel: vi.fn(),
  } as unknown as ChatInstance;
}

function streamMessage(overrides?: Partial<ZulipMessage>): ZulipMessage {
  return {
    id: 42,
    type: "stream",
    stream_id: 7,
    subject: "release planning",
    display_recipient: "general",
    sender_id: 99,
    sender_email: "alice@example.com",
    sender_full_name: "Alice",
    content: "Hello bot",
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

function dmMessage(overrides?: Partial<ZulipMessage>): ZulipMessage {
  return {
    id: 43,
    type: "private",
    display_recipient: [
      { id: 99, email: "alice@example.com", full_name: "Alice" },
      { id: 1, email: "bot@example.com", full_name: "Bot" },
    ],
    sender_id: 99,
    sender_email: "alice@example.com",
    sender_full_name: "Alice",
    content: "ping",
    timestamp: 1_700_000_100,
    subject: "",
    ...overrides,
  };
}

function makeAdapter(): ZulipAdapter {
  return createZulipAdapter({
    site: "https://zulip.example.com/",
    apiKey: "test-key",
    botEmail: "bot@example.com",
    webhookToken: "secret",
    userName: "My Bot",
    logger: mockLogger,
  });
}

describe("createZulipAdapter", () => {
  it("requires an apiKey", () => {
    expect(() =>
      createZulipAdapter({ site: "https://zulip.example.com" })
    ).toThrow(ValidationError);
  });

  it("requires a site", () => {
    expect(() => createZulipAdapter({ apiKey: "k" })).toThrow(ValidationError);
  });

  it("normalises trailing slashes on the site URL", () => {
    const adapter = createZulipAdapter({
      site: "https://zulip.example.com//",
      apiKey: "k",
      botEmail: "bot@example.com",
    });
    expect(adapter).toBeInstanceOf(ZulipAdapter);
  });
});

describe("ZulipAdapter thread IDs", () => {
  const adapter = makeAdapter();

  it("encodes and decodes stream threads with arbitrary topic characters", () => {
    const topic = "release: v1 / final";
    const id = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic,
    });
    expect(id.startsWith("zulip:s:7:")).toBe(true);
    expect(adapter.decodeThreadId(id)).toEqual({
      type: "stream",
      streamId: 7,
      topic,
    });
  });

  it("encodes DM recipients in sorted order", () => {
    const id = adapter.encodeThreadId({
      type: "private",
      recipients: [99, 1, 42],
    });
    expect(id).toBe("zulip:p:1,42,99");
    expect(adapter.decodeThreadId(id)).toEqual({
      type: "private",
      recipients: [1, 42, 99],
    });
  });

  it("derives channelId from a stream thread", () => {
    const id = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic: "t",
    });
    expect(adapter.channelIdFromThreadId(id)).toBe("zulip:s:7");
  });

  it("isDM is true for private threads only", () => {
    const stream = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic: "t",
    });
    const dm = adapter.encodeThreadId({
      type: "private",
      recipients: [1, 2],
    });
    expect(adapter.isDM(stream)).toBe(false);
    expect(adapter.isDM(dm)).toBe(true);
  });

  it("rejects malformed thread IDs", () => {
    expect(() => adapter.decodeThreadId("zulip:wat:1")).toThrow(
      ValidationError
    );
  });
});

describe("ZulipAdapter parseMessage", () => {
  const adapter = makeAdapter();

  it("turns a stream message into a Message", () => {
    const parsed: Message<ZulipMessage> = adapter.parseMessage(streamMessage());
    expect(parsed.id).toBe("42");
    expect(parsed.text).toBe("Hello bot");
    expect(parsed.author.fullName).toBe("Alice");
    expect(parsed.threadId.startsWith("zulip:s:7:")).toBe(true);
    expect(parsed.metadata.edited).toBe(false);
  });

  it("turns a DM into a Message with sorted recipients", () => {
    const parsed = adapter.parseMessage(dmMessage());
    // bot user id unknown until refreshBotIdentity, so both ids are kept
    expect(parsed.threadId).toBe("zulip:p:1,99");
  });

  it("detects @**My Bot** as a mention", () => {
    const parsed = adapter.parseMessage(
      streamMessage({ content: "hey @**My Bot** ping" })
    );
    expect(parsed.isMention).toBe(true);
  });

  it("does not flag unrelated text as a mention", () => {
    const parsed = adapter.parseMessage(
      streamMessage({ content: "no one here" })
    );
    expect(parsed.isMention).toBe(false);
  });
});

describe("ZulipAdapter handleWebhook", () => {
  it("rejects requests with the wrong token", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        body: JSON.stringify({
          token: "wrong",
          message: streamMessage(),
        } satisfies ZulipWebhookPayload),
      })
    );
    expect(response.status).toBe(401);
  });

  it("dispatches a verified payload to chat.processMessage", async () => {
    const adapter = makeAdapter();
    const chat = createMockChat();
    // initialize() will call /api/v1/users/me — stub it
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        result: "success",
        user_id: 1,
        email: "bot@example.com",
        full_name: "My Bot",
      })
    );
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        body: JSON.stringify({
          token: "secret",
          message: streamMessage({ content: "hi @**My Bot**" }),
          bot_email: "bot@example.com",
          bot_user_id: 1,
        } satisfies ZulipWebhookPayload),
      })
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const [, threadId, message] = (
      chat.processMessage as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(threadId.startsWith("zulip:s:7:")).toBe(true);
    expect((message as Message<ZulipMessage>).isMention).toBe(true);
  });

  it("returns 400 for invalid JSON", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        body: "not-json",
      })
    );
    expect(response.status).toBe(400);
  });

  it("returns a JSON body Zulip can parse for successful acks", async () => {
    const adapter = makeAdapter();
    const chat = createMockChat();
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        result: "success",
        user_id: 1,
        email: "bot@example.com",
        full_name: "My Bot",
      })
    );
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        body: JSON.stringify({
          token: "secret",
          message: streamMessage(),
        } satisfies ZulipWebhookPayload),
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { response_not_required: boolean };
    expect(body.response_not_required).toBe(true);
  });

  it("returns a JSON error body on token mismatch", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        body: JSON.stringify({
          token: "wrong",
          message: streamMessage(),
        } satisfies ZulipWebhookPayload),
      })
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { result: string };
    expect(body.result).toBe("error");
  });
});

describe("ZulipAdapter postMessage", () => {
  it("POSTs to /api/v1/messages with stream params", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ result: "success", id: 100 }))
      // fetchSingleZulipMessage GET
      .mockResolvedValueOnce(
        jsonResponse({
          result: "success",
          message: streamMessage({ id: 100, content: "hello" }),
        })
      );

    const threadId = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic: "release",
    });

    const result = await adapter.postMessage(threadId, "hello");
    expect(result.id).toBe("100");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [postUrl, postInit] = mockFetch.mock.calls[0];
    expect(String(postUrl)).toBe("https://zulip.example.com/api/v1/messages");
    expect(postInit?.method).toBe("POST");
    const bodyParams = new URLSearchParams(postInit?.body as string);
    expect(bodyParams.get("type")).toBe("stream");
    expect(bodyParams.get("to")).toBe("7");
    expect(bodyParams.get("topic")).toBe("release");
    expect(bodyParams.get("content")).toContain("hello");
  });

  it("POSTs DMs with a JSON-encoded recipient list", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ result: "success", id: 200 }))
      .mockResolvedValueOnce(
        jsonResponse({
          result: "success",
          message: dmMessage({ id: 200, content: "yo" }),
        })
      );

    const threadId = adapter.encodeThreadId({
      type: "private",
      recipients: [1, 99],
    });
    await adapter.postMessage(threadId, "yo");

    const [, postInit] = mockFetch.mock.calls[0];
    const bodyParams = new URLSearchParams(postInit?.body as string);
    expect(bodyParams.get("type")).toBe("direct");
    expect(JSON.parse(bodyParams.get("to") ?? "null")).toEqual([1, 99]);
  });

  it("rejects empty content", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    const threadId = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic: "t",
    });
    await expect(adapter.postMessage(threadId, "   ")).rejects.toThrow(
      ValidationError
    );
  });

  it("converts SDK emoji placeholders to platform emoji on send", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ result: "success", id: 300 }))
      .mockResolvedValueOnce(
        jsonResponse({
          result: "success",
          message: streamMessage({ id: 300, content: "👋 Welcome!" }),
        })
      );

    const threadId = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic: "welcome",
    });
    await adapter.postMessage(threadId, "{{emoji:wave}} Welcome!");

    const [, postInit] = mockFetch.mock.calls[0];
    const bodyParams = new URLSearchParams(postInit?.body as string);
    const content = bodyParams.get("content") ?? "";
    expect(content).not.toContain("{{emoji:wave}}");
    expect(content).toContain("👋");
  });
});

describe("ZulipAdapter reactions and typing", () => {
  it("POSTs reactions with the bare emoji name", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    mockFetch.mockResolvedValueOnce(jsonResponse({ result: "success" }));
    await adapter.addReaction("zulip:s:7:dA", "42", ":tada:");

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toBe(
      "https://zulip.example.com/api/v1/messages/42/reactions"
    );
    expect(init?.method).toBe("POST");
    const bodyParams = new URLSearchParams(init?.body as string);
    expect(bodyParams.get("emoji_name")).toBe("tada");
  });

  it("starts a typing indicator on a stream", async () => {
    const adapter = makeAdapter();
    await adapter.initialize(createMockChat());
    mockFetch.mockReset();

    mockFetch.mockResolvedValueOnce(jsonResponse({ result: "success" }));
    const threadId = adapter.encodeThreadId({
      type: "stream",
      streamId: 7,
      topic: "t",
    });
    await adapter.startTyping(threadId);

    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toBe("https://zulip.example.com/api/v1/typing");
    const bodyParams = new URLSearchParams(init?.body as string);
    expect(bodyParams.get("type")).toBe("stream");
    expect(bodyParams.get("stream_id")).toBe("7");
    expect(bodyParams.get("op")).toBe("start");
  });
});
