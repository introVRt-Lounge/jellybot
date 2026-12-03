export type DiscordGuildMember = {
  userId: string;
  username: string;
  roles: string[];
};

type DiscordTokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
};

const DISCORD_API = "https://discord.com/api/v10";

export function isGuildMemberPayload(member: DiscordGuildMember | null | undefined): boolean {
  return Boolean(member?.userId);
}

export function parseDiscordGuildMember(payload: unknown): DiscordGuildMember | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const user = record.user;
  if (!user || typeof user !== "object") return null;
  const userRecord = user as Record<string, unknown>;
  const userId = typeof userRecord.id === "string" ? userRecord.id : null;
  const username = typeof userRecord.username === "string" ? userRecord.username : null;
  if (!userId || !username) return null;
  const roles = Array.isArray(record.roles)
    ? record.roles.filter((role): role is string => typeof role === "string")
    : [];
  return { userId, username, roles };
}

export function buildDiscordAuthorizeUrl(options: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: string[];
}): string {
  const scopes = (options.scopes ?? ["identify", "guilds.members.read"]).join(" ");
  const params = new URLSearchParams({
    client_id: options.clientId,
    response_type: "code",
    redirect_uri: options.redirectUri,
    scope: scopes,
    state: options.state,
    prompt: "none",
  });
  // prompt=none fails for first-time users; Discord falls through to consent when needed
  // only if we use consent. Prefer consent for reliability on first visit.
  params.set("prompt", "consent");
  return `https://discord.com/api/oauth2/authorize?${params.toString()}`;
}

export async function exchangeDiscordCode(options: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<DiscordTokenResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    client_id: options.clientId,
    client_secret: options.clientSecret,
    grant_type: "authorization_code",
    code: options.code,
    redirect_uri: options.redirectUri,
  });
  const response = await fetchImpl(`${DISCORD_API}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    throw new Error(`Discord token exchange failed (${response.status})`);
  }
  return (await response.json()) as DiscordTokenResponse;
}

export async function fetchCurrentGuildMember(options: {
  accessToken: string;
  guildId: string;
  fetchImpl?: typeof fetch;
}): Promise<DiscordGuildMember | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${DISCORD_API}/users/@me/guilds/${options.guildId}/member`, {
    headers: { Authorization: `Bearer ${options.accessToken}` },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Discord guild member lookup failed (${response.status})`);
  }
  return parseDiscordGuildMember(await response.json());
}
