import { createHash } from "node:crypto";

/** 由宿主调用。messageId 和 ordinal 必须随原始消息持久化；网络重试沿用同一上下文。 */
export function writeMetadata(event: {
  conversationId: string;
  messageId: string;
  ordinal: number;
  tool: "record_receipt" | "create_bill" | "create_transfer" | "update_bill" | "delete_bill";
}): { "qianji/requestId": string } {
  if (!event.conversationId || !event.messageId || !Number.isSafeInteger(event.ordinal) || event.ordinal < 1) {
    throw new Error("缺少原始会话、消息 ID 或有效的消息内操作序号。");
  }
  const identity = JSON.stringify([event.conversationId, event.messageId, event.ordinal, event.tool]);
  return { "qianji/requestId": "host-" + createHash("sha256").update(identity).digest("hex") };
}

/** 在宿主的 MCP dispatch 处构造 tools/call 参数。事件上下文来自消息队列，操作序号在调度时分配。 */
export function messageWriteCall(event: Parameters<typeof writeMetadata>[0], args: Record<string, unknown>) {
  return { name: "qianji_" + event.tool, arguments: args, _meta: writeMetadata(event) };
}
