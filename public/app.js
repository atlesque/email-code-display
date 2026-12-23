const $ = (id) => document.getElementById(id);
async function api(path, body) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.redirected || response.status === 401 || response.status === 403)
    throw new Error("Cloudflare Access sign-in required");
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(result.error || "Request failed"), {
      detail: result.detail,
    });
  return result;
}
let messageTimer;
function message(text, keep = false) {
  clearTimeout(messageTimer);
  $("message").textContent = text;
  if (!keep) messageTimer = setTimeout(() => message("", true), 10000);
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
async function refresh() {
  try {
    const s = await api("/api/status");
    $("dashboard").hidden = false;
    $("accounts").replaceChildren();
    for (const account of s.accounts) {
      const row = document.createElement("div");
      row.className = "account";
      const info = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = account.email;
      const status = document.createElement("p");
      const badge = document.createElement("span");
      badge.className =
        "badge" + (account.status === "connected" ? "" : " warn");
      badge.textContent = account.status;
      status.append(
        account.provider === "gmail" ? "Gmail" : "Outlook",
        badge,
        account.last_checked
          ? new Date(account.last_checked).toLocaleTimeString()
          : "",
      );
      info.append(name, status);
      const disconnect = document.createElement("button");
      disconnect.className = "secondary";
      disconnect.textContent = "Disconnect";
      disconnect.onclick = async () => {
        try {
          await api("/api/accounts/disconnect", { id: account.id });
          await refresh();
        } catch (e) {
          message(e.message);
        }
      };
      row.append(info, disconnect);
      $("accounts").append(row);
    }
    if (!s.accounts.length) {
      const empty = document.createElement("p");
      empty.textContent = "No inboxes connected.";
      $("accounts").append(empty);
    }
    for (const p of ["gmail", "outlook"]) {
      $(p).classList.toggle("disabled", !s.providers[p]);
      $(p).setAttribute("aria-disabled", String(!s.providers[p]));
    }
    $("provider-status").textContent = Object.entries(s.providers)
      .filter(([, ready]) => !ready)
      .map(
        ([p]) =>
          `${p === "gmail" ? "Google" : "Microsoft"} OAuth not configured.`,
      )
      .join(" ");
    renderModelStatus(s.model, s.aiHealth);
    syncAccountFilter(s.accounts);
    $("mail-test").title = s.mailTestTo
      ? "Sends a real code email to " + s.mailTestTo
      : "";
    $("last-poll").textContent = s.lastPoll
      ? "Last check: " + new Date(s.lastPoll).toLocaleString()
      : "No checks yet.";
  } catch (e) {
    $("dashboard").hidden = true;
    message("Session expired. Reload to sign in.", true);
  }
}
$("check").onclick = async () => {
  try {
    await api("/api/check", {});
    message("Inbox check started.");
  } catch (e) {
    message(e.message);
  }
};
$("test").onclick = async () => {
  try {
    await api("/api/test-display", {});
    message("Test code sent.");
    pollDisplay();
  } catch (e) {
    message(e.message);
  }
};
// Sends a real email, then requests inbox checks until its code is on the display.
const MAIL_TEST_CHECK_MS = 15000,
  MAIL_TEST_TIMEOUT_MS = 180000;
let mailTest = null;
$("mail-test").onclick = async () => {
  try {
    $("mail-test").disabled = true;
    const sent = await api("/api/test-mail", {});
    mailTest = { ...sent, lastCheck: 0 };
    message(
      `Sent code ${sent.code} to ${sent.to}. Waiting for the inbox…`,
      true,
    );
    trackMailTest();
  } catch (e) {
    $("mail-test").disabled = false;
    message(e.message);
  }
};
async function trackMailTest() {
  if (!mailTest) return;
  const elapsed = Date.now() - mailTest.sentAt;
  if (screen.code === mailTest.code) {
    message(
      `Code ${mailTest.code} reached the display ${Math.round(elapsed / 1000)}s after sending.`,
    );
    mailTest = null;
  } else if (elapsed > MAIL_TEST_TIMEOUT_MS) {
    message(
      `Code ${mailTest.code} did not reach the display within 3 minutes. Check ${mailTest.to}, including spam.`,
    );
    mailTest = null;
  } else if (Date.now() - mailTest.lastCheck >= MAIL_TEST_CHECK_MS) {
    mailTest.lastCheck = Date.now();
    try {
      await api("/api/check", {});
    } catch {}
  }
  if (!mailTest) $("mail-test").disabled = false;
}

// Mirrors firmware/email_code_display/power_policy.h and fetchCode().
const POLL_MS = 5000,
  IDLE_SCREEN_MS = 15000,
  CODE_BRIGHT_MS = 30000;
const screen = { id: "", code: "", service: "", provider: "", deadline: 0 };
let screenActivity = Date.now();
function clearScreen() {
  Object.assign(screen, { id: "", code: "", service: "", provider: "" });
  screen.deadline = 0;
  screenActivity = Date.now();
}
async function pollDisplay() {
  if (document.hidden || $("dashboard").hidden) return;
  try {
    const started = Date.now();
    const r = await api("/api/display");
    if (!r.code) {
      if (screen.code) clearScreen();
    } else {
      const seconds = Math.min(300, r.remainingSeconds);
      const deadline = started + seconds * 1000;
      const changed = r.id !== screen.id || r.code !== screen.code;
      // Repeated responses never extend an existing code's deadline.
      screen.deadline = changed
        ? deadline
        : Math.min(screen.deadline, deadline);
      Object.assign(screen, {
        id: r.id,
        code: r.code,
        service: r.service || "",
        provider: r.provider || "",
      });
      if (changed) screenActivity = Date.now();
    }
  } catch {}
  renderScreen();
}
function renderScreen() {
  const now = Date.now();
  if (screen.code && now >= screen.deadline) clearScreen();
  const elapsed = now - screenActivity;
  const state = screen.code
    ? elapsed < CODE_BRIGHT_MS
      ? "bright"
      : "dim"
    : elapsed < IDLE_SCREEN_MS
      ? "idle"
      : "asleep";
  const el = $("screen");
  el.className = "display-preview " + state;
  el.classList.toggle("long", screen.code.length > 8);
  $("screen-service").textContent = screen.code
    ? screen.service
    : "Ready for your next code";
  $("screen-code").textContent = screen.code;
  $("screen-footer").textContent = screen.code
    ? `${screen.provider}  /  ${Math.floor((screen.deadline - now) / 1000)}s`
    : "";
  $("screen-state").textContent = screen.code
    ? "Code"
    : state === "idle"
      ? "Idle"
      : "Asleep";
  $("screen-state").classList.toggle("off", !screen.code);
}
// Clicking the preview acts like the device button when no code is shown.
$("screen").onclick = () => {
  if (!screen.code) screenActivity = Date.now();
  renderScreen();
};
document.addEventListener("visibilitychange", pollDisplay);

// AI model
let models = [],
  benchmarks = {},
  currentModel = "",
  switching = "";
const benchmarking = new Set(),
  openScores = new Set();
const price = (value) =>
  value === null
    ? "–"
    : "$" +
      value.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 4,
      });
function renderModelStatus(model, health) {
  const changed = currentModel !== model;
  currentModel = model;
  $("model-name").textContent = model;
  const badge = $("model-health");
  badge.className = "badge" + (!health ? " off" : health.ok ? "" : " warn");
  badge.textContent = !health
    ? "Not used yet"
    : (health.ok ? "Working" : "Failing") +
      ", " +
      new Date(health.at).toLocaleString();
  const failing = Boolean(health && !health.ok);
  $("alert").hidden = !failing;
  if (failing) {
    $("alert-title").textContent =
      "The AI model is failing, so codes can be missed";
    $("alert-text").textContent =
      `${model}: ${health.error}` +
      (health.detail ? ` (${health.detail})` : "");
  }
  if (changed && models.length) renderModels();
}
function renderModels() {
  const query = $("model-search").value.trim().toLowerCase(),
    sort = $("model-sort").value;
  const shown = models.filter((m) => m.id.toLowerCase().includes(query));
  const cost = (m, missing) => (m.cost === null ? missing : m.cost);
  const score = (m) => benchmarks[m.id]?.score ?? -1;
  shown.sort((a, b) =>
    sort === "name"
      ? a.id.localeCompare(b.id)
      : sort === "score"
        ? score(b) - score(a) || cost(a, Infinity) - cost(b, Infinity)
        : sort === "expensive"
          ? cost(b, -1) - cost(a, -1)
          : cost(a, Infinity) - cost(b, Infinity),
  );
  $("models").replaceChildren(
    ...shown.flatMap((m) => {
      const row = el("tr", m.id === currentModel ? "current" : "");
      const name = el("td", "model-id");
      const [, author, ...rest] = m.id.split("/");
      name.append(el("strong", "", rest.join("/")), el("span", "", author));
      if (m.retiresOn)
        name.append(
          el(
            "span",
            "retires",
            "Retires " + new Date(m.retiresOn).toLocaleDateString(),
          ),
        );
      const action = el("td", "number row-actions");
      const test = el(
        "button",
        "secondary small-button",
        benchmarking.has(m.id) ? "Scoring…" : "Benchmark",
      );
      test.disabled = benchmarking.has(m.id);
      test.setAttribute("aria-label", "Benchmark " + m.id);
      test.onclick = () => benchmark(m.id);
      action.append(test);
      if (m.id === currentModel) action.append(el("span", "badge", "In use"));
      else {
        const button = el(
          "button",
          "secondary small-button",
          switching === m.id ? "Testing…" : "Use",
        );
        button.disabled = Boolean(switching);
        button.setAttribute("aria-label", "Use " + m.id);
        button.onclick = () => switchModel(m.id);
        action.append(button);
      }
      row.append(
        name,
        el("td", "number", price(m.inputPrice)),
        el("td", "number", price(m.outputPrice)),
        el("td", "number", price(m.cost)),
        scoreCell(m.id),
        action,
      );
      return openScores.has(m.id) && benchmarks[m.id]
        ? [row, scoreDetails(m.id)]
        : [row];
    }),
  );
  if (!shown.length) {
    const row = el("tr"),
      cell = el("td", "", "No models match.");
    cell.colSpan = 6;
    row.append(cell);
    $("models").append(row);
  }
}
function scoreCell(id) {
  const cell = el("td", "number"),
    result = benchmarks[id];
  if (!result) {
    cell.textContent = "–";
    return cell;
  }
  const button = el("button", "score", `${result.score}/${result.total}`);
  button.setAttribute("aria-expanded", String(openScores.has(id)));
  button.setAttribute("aria-label", `Score details for ${id}`);
  button.onclick = () => {
    if (!openScores.delete(id)) openScores.add(id);
    renderModels();
  };
  cell.append(button);
  if (result.outdated) cell.append(el("span", "outdated", "Outdated"));
  return cell;
}
function scoreDetails(id) {
  const result = benchmarks[id],
    row = el("tr", "score-details"),
    cell = el("td");
  cell.colSpan = 6;
  cell.append(
    el(
      "p",
      "",
      `Tested ${new Date(result.ranAt).toLocaleString()}, ${(result.ms / 1000).toFixed(1)} s per email on average.` +
        (result.outdated
          ? " The sample emails have changed since; run it again."
          : ""),
    ),
  );
  const list = el("ul");
  for (const miss of result.misses)
    list.append(
      el(
        "li",
        "",
        `${miss.name}: ` +
          (miss.error ??
            (miss.expected === null
              ? `took ${miss.got} for a code.`
              : miss.got === null
                ? `missed ${miss.expected}.`
                : `gave ${miss.got} instead of ${miss.expected}.`)),
      ),
    );
  if (!result.misses.length) list.append(el("li", "", "No mistakes."));
  cell.append(list);
  row.append(cell);
  return row;
}
async function benchmark(id) {
  benchmarking.add(id);
  renderModels();
  try {
    const result = await api("/api/benchmark", { model: id });
    benchmarks[id] = { ...result, ranAt: Date.now(), outdated: false };
    message(`${id} scored ${result.score} out of ${result.total}.`);
  } catch (e) {
    message(
      `${id} could not be scored: ${e.message}` +
        (e.detail ? ` (${e.detail})` : ""),
    );
  }
  benchmarking.delete(id);
  renderModels();
}
async function switchModel(id) {
  switching = id;
  renderModels();
  message(`Testing ${id} on two sample emails…`, true);
  try {
    const result = await api("/api/models", { model: id });
    currentModel = id;
    message(
      `Now using ${id}. It read both test emails in ${(result.ms / 1000).toFixed(1)} s.`,
    );
  } catch (e) {
    message(
      `Still using ${currentModel}. ${id} failed the test: ${e.message}` +
        (e.detail ? ` (${e.detail})` : ""),
    );
  }
  switching = "";
  renderModels();
  refresh();
}
async function openModels(open) {
  $("model-picker").hidden = !open;
  $("model-toggle").setAttribute("aria-expanded", String(open));
  $("model-toggle").textContent = open ? "Close" : "Change model";
  if (!open) return;
  try {
    ({ models, benchmarks } = await api("/api/models"));
    renderModels();
  } catch (e) {
    message(e.message);
  }
}
$("model-toggle").onclick = () => openModels($("model-picker").hidden);
$("alert-action").onclick = async () => {
  await openModels(true);
  $("model-card").scrollIntoView({ behavior: "smooth" });
};
$("model-search").oninput = renderModels;
$("model-sort").onchange = renderModels;

// Activity
const OUTCOMES = {
  code: ["Code found", ""],
  none: ["No code", " off"],
  ai_failed: ["AI failed", " warn"],
  mailbox_failed: ["Inbox check failed", " warn"],
};
let logs = [],
  logsMore = false,
  olderLoaded = false;
const openLogs = new Set();
function syncAccountFilter(accounts) {
  const select = $("log-account"),
    value = select.value;
  select.replaceChildren(
    new Option("All inboxes", ""),
    ...accounts.map((a) => new Option(a.email, a.id)),
  );
  select.value = accounts.some((a) => a.id === value) ? value : "";
}
async function loadLogs(older = false) {
  if (document.hidden || $("dashboard").hidden) return;
  const filter = {
    account: $("log-account").value,
    outcome: $("log-outcome").value,
  };
  const query = new URLSearchParams(filter);
  if (older && logs.length) query.set("before", logs.at(-1).checkedAt);
  try {
    const result = await api("/api/logs?" + query);
    // The filter changed while this request was running.
    if (
      filter.account !== $("log-account").value ||
      filter.outcome !== $("log-outcome").value
    )
      return;
    logs = older ? [...logs, ...result.entries] : result.entries;
    logsMore = result.more;
    olderLoaded = older || olderLoaded;
    renderLogs();
  } catch (e) {
    message(e.message);
  }
}
function renderLogs() {
  $("logs-more").hidden = !logsMore;
  if (!logs.length) {
    $("logs").replaceChildren(
      el("p", "small", "Nothing here yet. Entries are kept for 7 days."),
    );
    return;
  }
  $("logs").replaceChildren(
    ...logs.map((entry) => {
      const [label, tone] = OUTCOMES[entry.outcome];
      const details = el("details", "log");
      details.open = openLogs.has(entry.id);
      details.ontoggle = () =>
        details.open ? openLogs.add(entry.id) : openLogs.delete(entry.id);
      const summary = el("summary");
      const title = el("div", "log-title");
      title.append(
        el(
          "strong",
          "",
          entry.subject ||
            (entry.outcome === "mailbox_failed"
              ? "Inbox could not be checked"
              : "(no subject)"),
        ),
        el(
          "span",
          "",
          [
            entry.from,
            entry.account,
            new Date(entry.checkedAt).toLocaleString(),
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      summary.append(title);
      if (entry.code) summary.append(el("code", "", entry.code));
      if (entry.outcome === "code" && (entry.error || entry.pushFailed))
        summary.append(
          el("span", "badge warn", entry.pushFailed ? "Not sent" : "AI failed"),
        );
      summary.append(el("span", "badge" + tone, label));
      const facts = el("dl");
      const fact = (name, value) => {
        if (value) facts.append(el("dt", "", name), el("dd", "", value));
      };
      fact("Result", entry.note);
      fact(
        "Problem",
        entry.error && entry.count > 1
          ? `${entry.error} Happened ${entry.count} times.`
          : entry.error,
      );
      fact("Error text", entry.detail);
      fact("AI model", entry.model);
      fact("Push", entry.push);
      fact(
        "Received",
        entry.receivedAt &&
          `${new Date(entry.receivedAt).toLocaleString()}, checked ${Math.max(0, Math.round((entry.checkedAt - entry.receivedAt) / 1000))} s later`,
      );
      details.append(summary, facts);
      if (entry.url) {
        const link = el("a", "small", "Open email");
        link.href = entry.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        details.append(link);
      }
      return details;
    }),
  );
}
$("log-account").onchange = $("log-outcome").onchange = () => {
  olderLoaded = false;
  loadLogs();
};
$("logs-more").onclick = () => loadLogs(true);
$("diagnose").onclick = async () => {
  const button = $("diagnose"),
    list = $("diagnostics");
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const { checks } = await api("/api/diagnostics", {});
    list.replaceChildren(
      ...checks.map((c) => {
        const item = el("li"),
          text = el("div");
        text.append(
          el("strong", "", c.name),
          el("span", "", c.text + (c.detail ? ` (${c.detail})` : "")),
        );
        item.append(
          text,
          el("span", "badge" + (c.ok ? "" : " warn"), c.ok ? "OK" : "Problem"),
        );
        return item;
      }),
    );
    list.hidden = false;
    refresh();
  } catch (e) {
    message(e.message);
  }
  button.disabled = false;
  button.textContent = "Run diagnostics";
};

refresh().then(() => {
  pollDisplay();
  loadLogs();
});
setInterval(refresh, 15000);
// Keeps older pages in place once they are loaded.
setInterval(() => {
  if (!olderLoaded) loadLogs();
}, 15000);
setInterval(pollDisplay, POLL_MS);
setInterval(renderScreen, 250);
setInterval(trackMailTest, 1000);
