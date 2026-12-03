const API_ORIGIN = window.JELLYBOT_API_ORIGIN || "https://jellybot-api.introvrtlounge.com";

const authStatus = document.getElementById("auth-status");
const authError = document.getElementById("auth-error");
const loginBtn = document.getElementById("login-btn");
const logoutBtn = document.getElementById("logout-btn");
const tryPanel = document.getElementById("try-panel");
const quoteInput = document.getElementById("quote-q");
const resultsList = document.getElementById("quote-results");
const selectedCue = document.getElementById("selected-cue");
const trimPanel = document.getElementById("trim-panel");
const durationInput = document.getElementById("clip-duration");
const paddingInput = document.getElementById("clip-padding");
const subtitlesInput = document.getElementById("clip-subtitles");
const renderBtn = document.getElementById("render-btn");
const rerenderBtn = document.getElementById("rerender-btn");
const previewBox = document.getElementById("preview-box");
const previewMeta = document.getElementById("preview-meta");
const previewPlan = document.getElementById("preview-plan");
const previewVideo = document.getElementById("preview-video");
const downloadBtn = document.getElementById("download-btn");

/** @type {null | { matchToken: string, title: string, text: string, startMs: number, endMs: number }} */
let selected = null;
let lastDownloadUrl = null;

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

function formatClock(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const whole = Math.floor(rem);
  const frac = Math.round((rem - whole) * 10);
  const sec = frac ? `${whole}.${frac}` : String(whole);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${sec.padStart(2, "0")}`;
  return `${m}:${sec.padStart(2, "0")}`;
}

async function refreshAuth() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("error") === "not_a_member") {
    showError("Discord account is not in the introVRt Lounge guild.");
  }

  const response = await api("/api/v1/auth/me");
  if (!response.ok) {
    authStatus.textContent = "Sign in with Discord to search quotes and render clips.";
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
  const returnTo = `${window.location.origin}/app`;
  window.location.href = `${API_ORIGIN}/api/v1/auth/login?return_to=${encodeURIComponent(returnTo)}`;
});

logoutBtn.addEventListener("click", async () => {
  await api("/api/v1/auth/logout", { method: "POST" });
  selected = null;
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
    button.addEventListener("click", () => selectCue(row));
    li.appendChild(button);
    resultsList.appendChild(li);
  }
}

function selectCue(row) {
  selected = {
    matchToken: row.matchToken,
    title: row.seriesName || row.title,
    text: row.text,
    startMs: row.startMs,
    endMs: row.endMs,
  };
  selectedCue.hidden = false;
  selectedCue.textContent = `Selected: ${selected.title} @ ${formatClock(row.startMs / 1000)} - "${selected.text}"`;
  trimPanel.hidden = false;
  previewBox.hidden = true;
  rerenderBtn.hidden = true;
  downloadBtn.hidden = true;
  if (lastDownloadUrl) {
    URL.revokeObjectURL(lastDownloadUrl);
    lastDownloadUrl = null;
  }
  previewVideo.removeAttribute("src");
}

async function renderSelected() {
  if (!selected) return;
  previewBox.hidden = false;
  previewMeta.textContent = "Rendering preview…";
  previewPlan.textContent = "";
  previewVideo.removeAttribute("src");
  downloadBtn.hidden = true;
  renderBtn.disabled = true;
  rerenderBtn.disabled = true;

  const body = {
    matchToken: selected.matchToken,
    duration: durationInput.value.trim() || undefined,
    padding: paddingInput.value.trim() || undefined,
    subtitles: subtitlesInput.checked,
  };

  try {
    const response = await api("/api/v1/quotes/preview", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      previewMeta.textContent = err.error || `Preview failed (${response.status})`;
      return;
    }
    const payload = await response.json();
    previewMeta.textContent = `${payload.label} - ${payload.quoteText}`;
    const planBits = [];
    if (payload.startSeconds != null) planBits.push(`start ${formatClock(payload.startSeconds)}`);
    if (payload.durationSeconds != null) planBits.push(`${payload.durationSeconds}s long`);
    if (payload.paddingSeconds != null) planBits.push(`padding ${payload.paddingSeconds}s`);
    if (subtitlesInput.checked) planBits.push("subtitles on");
    previewPlan.textContent = planBits.join(" · ");

    const mediaUrl = `${API_ORIGIN}${payload.downloadPath}`;
    // Blob URL so download works cross-origin with credentials.
    const media = await fetch(mediaUrl, { credentials: "include" });
    if (!media.ok) {
      previewMeta.textContent = `Preview download failed (${media.status})`;
      return;
    }
    const blob = await media.blob();
    if (lastDownloadUrl) URL.revokeObjectURL(lastDownloadUrl);
    lastDownloadUrl = URL.createObjectURL(blob);
    previewVideo.src = lastDownloadUrl;
    downloadBtn.href = lastDownloadUrl;
    downloadBtn.download = `${(payload.label || "jellybot-clip").replace(/[^\w.-]+/g, "_")}.mp4`;
    downloadBtn.hidden = false;
    rerenderBtn.hidden = false;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    previewMeta.textContent =
      /failed to fetch|networkerror|load failed/i.test(message)
        ? "Preview request failed (network or session). Sign in again, then re-render."
        : `Preview failed: ${message}`;
  } finally {
    renderBtn.disabled = false;
    rerenderBtn.disabled = false;
  }
}

renderBtn.addEventListener("click", () => void renderSelected());
rerenderBtn.addEventListener("click", () => void renderSelected());

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

void refreshAuth();
