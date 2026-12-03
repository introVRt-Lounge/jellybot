/** Discord spoiler markdown helpers for public quote posts (#132). */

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
}): string {
  const spoiled = wrapDiscordSpoiler(options.previewLines.join("\n"));
  return [spoiled, `-# Requested by <@${options.requesterUserId}>`].join("\n");
}
