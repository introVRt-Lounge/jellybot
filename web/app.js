const API_ORIGIN = window.JELLYBOT_API_ORIGIN || "https://api.jellybot.introvrtlounge.com";

const authStatus = document.getElementById("auth-status");
const authError = document.getElementById("auth-error");
const loginBtn = document.getElementById("login-btn");
const logoutBtn = document.getElementById("logout-btn");
const tryPanel = document.getElementById("try-panel");
const quoteInput = document.getElementById("quote-q");
const resultsList = document.getElementById("quote-results");
const previewBox = document.getElementById("preview-box");
const previewMeta = document.getElementById("preview-meta");
const previewVideo = document.getElementById("preview-video");

function showError(message) {
  authError.hidden = !message;
  authError.textContent = message || "";
}

async function api(path, options = {}) {
  const response = await fetch(`${API_ORIGIN}${path}`, {
    credentials: "include",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  return response;
}

async function refreshAuth() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("error") === "not_a_member") {
    showError("Discord account is not in the introVRt Lounge guild.");
  }

  const response = await api("/api/v1/auth/me");
  if (!response.ok) {
    authStatus.textContent = "Sign in with Discord to search quotes.";
    loginBtn.hidden = false;
    logoutBtn.hidden = true;
    tryPanel.hidden = true;
    return;
  }
  const me = await response.json();
  authStatus.textContent = `Signed in as ${me.username}`;
  loginBtn.hidden = true;
  logoutBtn.hidden = false;
  tryPanel.hidden = false;
}

loginBtn.addEventListener("click", () => {
  const returnTo = `${window.location.origin}/app.html`;
  window.location.href = `${API_ORIGIN}/api/v1/auth/login?return_to=${encodeURIComponent(returnTo)}`;
});

logoutBtn.addEventListener("click", async () => {
  await api("/api/v1/auth/logout", { method: "POST" });
  await refreshAuth();
});

let debounceTimer = null;
let searchGeneration = 0;
quoteInput.addEventListener("input", () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => void searchQuotes(quoteInput.value.trim()), 250);
});

async function searchQuotes(query) {
  const generation = ++searchGeneration;
  resultsList.innerHTML = "";
  previewBox.hidden = true;
  if (query.length < 2) return;
  const response = await api(`/api/v1/quotes/suggest?q=${encodeURIComponent(query)}`);
  if (generation !== searchGeneration) return;
  if (!response.ok) {
    resultsList.innerHTML = `<li class="muted">Search failed (${response.status})</li>`;
    return;
  }
  const payload = await response.json();
  if (generation !== searchGeneration) return;
  for (const row of payload.results || []) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    const title = row.seriesName || row.title;
    const year = row.productionYear ? ` (${row.productionYear})` : "";
    button.type = "button";
    button.innerHTML = `<strong>${escapeHtml(title)}${year}</strong><br /><span class="muted">${escapeHtml(row.text)}</span>`;
    button.addEventListener("click", () => void renderPreview(row));
    li.appendChild(button);
    resultsList.appendChild(li);
  }
}

async function renderPreview(row) {
  previewMeta.textContent = "Rendering preview…";
  previewBox.hidden = false;
  previewVideo.removeAttribute("src");
  const response = await api("/api/v1/quotes/preview", {
    method: "POST",
    body: JSON.stringify({ matchToken: row.matchToken }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    previewMeta.textContent = err.error || `Preview failed (${response.status})`;
    return;
  }
  const payload = await response.json();
  previewMeta.textContent = `${payload.label} — ${payload.quoteText}`;
  previewVideo.src = `${API_ORIGIN}${payload.downloadPath}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

void refreshAuth();
