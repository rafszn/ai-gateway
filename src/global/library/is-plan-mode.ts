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
  let mode: "plan" | "default" | undefined;

  for (const message of body.messages ?? body.input ?? []) {
    if (message.role !== "developer" && message.role !== "system") continue;

    const text = [
      message.text ?? "",
      typeof message.content === "string" ? message.content : "",
      ...(Array.isArray(message.content)
        ? message.content.map((part) => part.text ?? "")
        : []),
    ].join("\n");

    for (const [, header] of text.matchAll(
      /<collaboration_mode>\s*#\s*([^\r\n]+)/g,
    )) {
      if (/^Plan Mode\b/i.test(header.trim())) mode = "plan";
      if (/^Collaboration Mode:\s*Default\b/i.test(header.trim())) {
        mode = "default";
      }
    }
  }

  return mode === "plan";
}

export { isPlanMode };
