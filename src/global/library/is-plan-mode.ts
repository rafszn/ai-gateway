type Message = {
  role?: string;
  text?: string;
  content?: string | Array<{ text?: string }>;
};

type GatewayBody = {
  input?: Message[];
  messages?: Message[];
};

function isPlanMode(body: GatewayBody): boolean {
  const messages = body.messages ?? body.input ?? [];

  return messages.some((message) => {
    if (message.role !== "developer" && message.role !== "system") return false;

    const text = [
      message.text ?? "",
      typeof message.content === "string" ? message.content : "",
      ...(Array.isArray(message.content)
        ? message.content.map((part) => part.text ?? "")
        : []),
    ].join("\n");

    return /<collaboration_mode>\s*#\s*Plan Mode\b/i.test(text);
  });
}

export { isPlanMode };
