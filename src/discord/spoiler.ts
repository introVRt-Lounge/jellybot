/** Discord spoiler markdown helpers for public clip posts (#132, #263). */

export function wrapDiscordSpoiler(text: string): string {
  if (!text.trim()) return text;
  const trimmed = text.trimEnd();
  if (trimmed.startsWith("||") && trimmed.endsWith("||") && trimmed.length >= 4) {
    return text;
  }
  return `||${trimmed}||`;
}

export function formatPublicQuotePostContent(options: {
  previewLines: string[];
  requesterUserId: string;
  asSpoiler?: boolean;
}): string {
  const body = options.previewLines.join("\n");
  const visible = options.asSpoiler ? wrapDiscordSpoiler(body) : body;
  return [visible, `-# Requested by <@${options.requesterUserId}>`].join("\n");
}
