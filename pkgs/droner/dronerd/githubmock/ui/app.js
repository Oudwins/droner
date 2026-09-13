"use strict";

const $ = (id) => document.getElementById(id);
const pretty = (value) => JSON.stringify(value, null, 2);
const copy = (value) => JSON.parse(JSON.stringify(value));
let snapshot = { repositories: [], targets: [], faults: [], requests: [] };
let target = null;
let repository = null;
let selectedPR = "";
let dirty = false;
let faultDirty = false;
let loading = 0;
let refreshing = false;
let noticeTimer;
let lastJournal = "";
const invalidEditors = new Set();

function notice(message, error = false) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = false;
  if (!error)
    noticeTimer = setTimeout(() => {
      $("notice").hidden = true;
    }, 6000);
}

function on(id, event, handler) {
  $(id).addEventListener(event, (e) => {
    try {
      Promise.resolve(handler(e)).catch((error) => notice(error.message, true));
    } catch (error) {
      notice(error.message, true);
    }
  });
}

async function api(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.message || `HTTP ${response.status}`);
  return result;
}

function repoPath(t = target) {
  return `control/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}`;
}

function markDirty() {
  dirty = true;
  $("dirty").textContent = "Unsaved draft";
  $("dirty").style.color = "var(--accent)";
}

function syncJSON() {
  $("repo-json").value = pretty(repository);
  markDirty();
}

function requireValid() {
  if (invalidEditors.size)
    throw new Error("Fix the highlighted JSON editor before continuing.");
}

function clearInvalid() {
  invalidEditors.clear();
  document
    .querySelectorAll(".invalid")
    .forEach((el) => el.classList.remove("invalid"));
}

function setRepository(repo) {
  repository = copy(repo);
  clearInvalid();
  dirty = false;
  $("dirty").textContent = "Saved";
  $("dirty").style.color = "";
  $("repo-json").value = pretty(repository);
  renderEditor();
}

function sameTarget(a, b) {
  return (
    a && b && a.owner === b.owner && a.repo === b.repo && a.branch === b.branch
  );
}

function renderTargets() {
  const container = $("targets");
  container.replaceChildren();
  const filter = $("filter").value.toLowerCase();
  $("target-count").textContent = snapshot.targets.length;
  for (const item of snapshot.targets) {
    if (
      !`${item.owner}/${item.repo} ${item.branch}`
        .toLowerCase()
        .includes(filter)
    )
      continue;
    const button = document.createElement("button");
    button.className = "target" + (sameTarget(item, target) ? " active" : "");
    button.setAttribute("aria-pressed", String(!!sameTarget(item, target)));
    const repo = document.createElement("span");
    repo.className = "repo";
    repo.textContent = `${item.owner}/${item.repo}`;
    const branch = document.createElement("strong");
    branch.textContent = item.branch;
    const meta = document.createElement("small");
    meta.textContent = `${item.requestCount} requests · last ${new Date(item.lastSeen).toLocaleTimeString()}`;
    button.append(repo, branch, meta);
    button.addEventListener("click", () =>
      selectTarget(item).catch((error) => notice(error.message, true)),
    );
    container.append(button);
  }
  if (!container.children.length) {
    const empty = document.createElement("p");
    empty.className = "muted small";
    empty.textContent = snapshot.targets.length
      ? "No matching branches."
      : "Waiting for Droner to poll…";
    container.append(empty);
  }
}

async function selectTarget(item) {
  if (sameTarget(item, target)) return;
  if (dirty && !confirm("Discard unsaved repository edits?")) return;
  const version = ++loading;
  const repo = await api(repoPath(item));
  if (version !== loading) return;
  target = item;
  selectedPR = "";
  $("create-form").hidden = true;
  setRepository(repo);
  showTab("workspace");
  renderTargets();
}

function currentPull() {
  return repository?.pulls?.[selectedPR];
}

function defaultCommit() {
  return {
    status: { state: "pending", statuses: [] },
    checks: { total_count: 0, check_runs: [] },
  };
}

function currentCommit(create = false) {
  const sha = currentPull()?.head?.sha;
  if (!sha) {
    if (create) throw new Error("Set a head SHA before editing commit data.");
    return defaultCommit();
  }
  if (!repository.commits[sha] && create)
    repository.commits[sha] = defaultCommit();
  return repository.commits[sha] || defaultCommit();
}

function fill(id, value) {
  $(id).value = value ?? "";
}

function renderEditor() {
  $("welcome").hidden = !!target;
  $("editor").hidden = !target;
  if (!target || !repository) return;
  $("repo-label").textContent = `${target.owner} / ${target.repo}`;
  $("branch-label").textContent = target.branch;
  fill(
    "branch-exists",
    Object.hasOwn(repository.branches, target.branch)
      ? String(repository.branches[target.branch])
      : "unset",
  );
  const pulls = Object.entries(repository.pulls).filter(
    ([number, pull]) =>
      pull?.head?.ref === target.branch || number === selectedPR,
  );
  pulls.sort(([a], [b]) => Number(b) - Number(a));
  if (!pulls.some(([number]) => number === selectedPR))
    selectedPR = pulls[0]?.[0] || "";
  $("pull-select").replaceChildren();
  for (const [number, pull] of pulls) {
    const option = document.createElement("option");
    option.value = number;
    option.textContent = `#${number} · ${pull.title || "Untitled"}`;
    $("pull-select").append(option);
  }
  fill("pull-select", selectedPR);
  $("pull-select").disabled = !pulls.length;
  $("no-pull").hidden = pulls.length > 0;
  $("pull-editor").hidden = !pulls.length;
  const pull = currentPull();
  if (!pull) return;
  $("pr-badge").textContent = pull.merged_at
    ? "MERGED"
    : String(pull.state || "unknown").toUpperCase();
  fill("pr-title", pull.title);
  fill("pr-state", pull.state);
  fill("pr-draft", String(pull.draft ?? false));
  fill("pr-head", pull.head?.ref);
  fill("pr-base", pull.base?.ref);
  fill("pr-sha", pull.head?.sha);
  fill("pr-mergeable", String(pull.mergeable ?? null));
  fill("pr-mergeable-state", pull.mergeable_state);
  fill("pr-url", pull.html_url);
  fill(
    "pr-reviewers",
    Array.isArray(pull.requested_reviewers)
      ? pull.requested_reviewers.map((user) => user.login).join(", ")
      : "",
  );
  fill(
    "pr-teams",
    Array.isArray(pull.requested_teams)
      ? pull.requested_teams.map((team) => team.slug).join(", ")
      : "",
  );
  fill("reviews-json", pretty(repository.reviews[selectedPR] || []));
  const commit = currentCommit();
  fill("status-json", pretty(commit.status));
  fill("checks-json", pretty(commit.checks));
}

function editPull(mutate) {
  requireValid();
  const pull = currentPull();
  if (!pull) throw new Error("Select a pull request first.");
  mutate(pull);
  pull.updated_at = new Date().toISOString();
  syncJSON();
}

function jsonEditor(id, accept) {
  on(id, "input", () => {
    markDirty();
    try {
      const value = JSON.parse($(id).value);
      accept(value);
      invalidEditors.delete(id);
      $(id).classList.remove("invalid");
      if (id !== "repo-json") $("repo-json").value = pretty(repository);
    } catch (error) {
      invalidEditors.add(id);
      $(id).classList.add("invalid");
      $("dirty").textContent = `${id}: ${error.message}`;
    }
  });
}

function object(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${name} must be an object`);
}

function renderJournal() {
  const signature = JSON.stringify(snapshot.requests);
  if (signature === lastJournal) return;
  lastJournal = signature;
  const container = $("requests");
  const open = new Set(
    [...container.querySelectorAll("details[open]")].map(
      (el) => el.dataset.key,
    ),
  );
  container.replaceChildren();
  $("request-count").textContent = snapshot.requests.length;
  for (const request of [...snapshot.requests].reverse()) {
    const detail = document.createElement("details");
    detail.className = "request";
    detail.dataset.key = request.at + request.path;
    detail.open = open.has(detail.dataset.key);
    const summary = document.createElement("summary");
    const status = document.createElement("span");
    status.className =
      "status" + (request.status >= 400 || request.status === 0 ? " bad" : "");
    status.textContent = request.status || "—";
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = `${request.method} ${request.path}`;
    const time = document.createElement("time");
    time.textContent = `${request.durationMs}ms · ${new Date(request.at).toLocaleTimeString()}`;
    summary.append(status, path, time);
    const meta = document.createElement("p");
    meta.className = "meta";
    meta.textContent = `${request.outcome}${request.faultId ? " · rule " + request.faultId : ""}${request.truncated ? " · body truncated" : ""}`;
    const body = document.createElement("pre");
    body.textContent = pretty(request.headers) + "\n\n" + request.body;
    detail.append(summary, meta, body);
    container.append(detail);
  }
  if (!snapshot.requests.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent =
      "No GitHub requests yet. Control API requests do not appear here.";
    container.append(empty);
  }
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    snapshot = await api("control/state");
    renderTargets();
    renderJournal();
    if (!faultDirty) $("faults-json").value = pretty(snapshot.faults);
    if (target && !dirty) {
      const latest = snapshot.repositories.find(
        (repo) => repo.owner === target.owner && repo.name === target.repo,
      ) || {
        owner: target.owner,
        name: target.repo,
        branches: {},
        pulls: {},
        reviews: {},
        commits: {},
      };
      if (pretty(latest) !== pretty(repository)) setRepository(latest);
    }
    $("connection-state").textContent = "● Connected";
  } catch (error) {
    $("connection-state").textContent = "○ " + error.message;
  } finally {
    refreshing = false;
  }
}

function showTab(name) {
  document.querySelectorAll(".tab-panel").forEach((el) => {
    el.hidden = el.id !== name;
  });
  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.classList.toggle("active", button.dataset.tab === name);
    button.setAttribute("aria-pressed", String(button.dataset.tab === name));
  });
}

document
  .querySelectorAll("[data-tab]")
  .forEach((button) =>
    button.addEventListener("click", () => showTab(button.dataset.tab)),
  );
on("filter", "input", renderTargets);
on("branch-exists", "change", () => {
  requireValid();
  const value = $("branch-exists").value;
  if (value === "unset") delete repository.branches[target.branch];
  else repository.branches[target.branch] = value === "true";
  syncJSON();
});
on("pull-select", "change", () => {
  requireValid();
  selectedPR = $("pull-select").value;
  renderEditor();
});
on("save", "click", async () => {
  requireValid();
  const sent = pretty(repository);
  const savedTarget = target;
  $("save").disabled = true;
  try {
    const saved = await api(repoPath(savedTarget), "PUT", repository);
    if (sameTarget(savedTarget, target) && sent === pretty(repository))
      setRepository(saved);
    notice("Repository saved. Responses are ready for Droner’s next poll.");
    await refresh();
  } finally {
    $("save").disabled = false;
  }
});
on("reload", "click", async () => {
  if (dirty && !confirm("Discard unsaved repository edits?")) return;
  const savedTarget = target;
  const repo = await api(repoPath(savedTarget));
  if (sameTarget(savedTarget, target)) setRepository(repo);
});
on("forget", "click", async () => {
  const q = new URLSearchParams({
    owner: target.owner,
    repo: target.repo,
    branch: target.branch,
  });
  await api(`control/targets?${q}`, "DELETE");
  notice(
    "Discovery forgotten. A future poll will discover it again. Resource documents are retained.",
  );
  await refresh();
});
on("reset", "click", async () => {
  if (
    !confirm(
      "Clear all simulated resources, discoveries, fault rules, and request history?",
    )
  )
    return;
  await api("control/reset", "POST");
  loading++;
  target = repository = null;
  selectedPR = "";
  dirty = faultDirty = false;
  clearInvalid();
  renderEditor();
  notice("Lab reset. Waiting for new polls.");
  await refresh();
});

on("new-pull", "click", () => {
  requireValid();
  const numbers = Object.keys(repository.pulls).map(Number);
  fill("new-number", Math.max(0, ...numbers) + 1);
  fill("new-title", target.branch);
  fill("new-sha", crypto.randomUUID().replaceAll("-", "") + "00000000");
  $("create-form").hidden = false;
  $("new-title").focus();
});
on("cancel-create", "click", () => {
  $("create-form").hidden = true;
});
on("create-form", "submit", (e) => {
  e.preventDefault();
  requireValid();
  const number = Number($("new-number").value);
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    Object.hasOwn(repository.pulls, String(number))
  )
    throw new Error("Choose an unused positive PR number.");
  const sha = $("new-sha").value.trim();
  if (!sha) throw new Error("A head SHA is required.");
  const now = new Date().toISOString();
  repository.pulls[number] = {
    number,
    title: $("new-title").value,
    state: "open",
    draft: false,
    created_at: now,
    updated_at: now,
    closed_at: null,
    merged_at: null,
    mergeable: null,
    mergeable_state: "unknown",
    html_url: `https://github.com/${target.owner}/${target.repo}/pull/${number}`,
    requested_reviewers: [],
    requested_teams: [],
    head: { ref: target.branch, sha },
    base: { ref: $("new-base").value },
  };
  repository.reviews[number] = [];
  repository.commits[sha] ??= defaultCommit();
  selectedPR = String(number);
  $("create-form").hidden = true;
  syncJSON();
  renderEditor();
});
on("remove-pull", "click", () => {
  requireValid();
  delete repository.pulls[selectedPR];
  delete repository.reviews[selectedPR];
  selectedPR = "";
  syncJSON();
  renderEditor();
});
document.querySelectorAll("[data-pr-action]").forEach((button) =>
  button.addEventListener("click", () => {
    try {
      editPull((pull) => {
        const action = button.dataset.prAction;
        const now = new Date().toISOString();
        pull.state = action === "open" ? "open" : "closed";
        pull.closed_at = action === "open" ? null : now;
        pull.merged_at = action === "merge" ? now : null;
      });
      renderEditor();
    } catch (error) {
      notice(error.message, true);
    }
  }),
);

const pullFields = {
  "pr-title": (p, v) => {
    p.title = v;
  },
  "pr-state": (p, v) => {
    p.state = v;
  },
  "pr-draft": (p, v) => {
    p.draft = v === "true";
  },
  "pr-head": (p, v) => {
    p.head.ref = v;
    if (p.head.label) p.head.label = p.head.label.split(":")[0] + ":" + v;
  },
  "pr-base": (p, v) => {
    p.base ??= {};
    p.base.ref = v;
  },
  "pr-sha": (p, v) => {
    p.head.sha = v;
  },
  "pr-mergeable": (p, v) => {
    p.mergeable = JSON.parse(v);
  },
  "pr-mergeable-state": (p, v) => {
    p.mergeable_state = v;
  },
  "pr-url": (p, v) => {
    p.html_url = v;
  },
  "pr-reviewers": (p, v) => {
    p.requested_reviewers = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((login) => ({ login }));
  },
  "pr-teams": (p, v) => {
    p.requested_teams = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((slug) => ({ slug }));
  },
};
for (const [id, mutate] of Object.entries(pullFields)) {
  on(id, "input", () => {
    editPull((pull) => mutate(pull, $(id).value));
  });
}
on("pr-sha", "change", () => {
  requireValid();
  const commit = currentCommit();
  fill("status-json", pretty(commit.status));
  fill("checks-json", pretty(commit.checks));
  notice(
    "Commit editors now show the selected SHA. Edit them to add commit data if this SHA is new.",
  );
});

jsonEditor("repo-json", (value) => {
  object(value, "Repository");
  for (const key of ["branches", "pulls", "reviews", "commits"])
    object(value[key], key);
  repository = value;
});
on("apply-json", "click", () => {
  requireValid();
  renderEditor();
  notice("Controls updated from the JSON draft. Save to publish.");
});
jsonEditor("reviews-json", (value) => {
  if (!Array.isArray(value)) throw new Error("Reviews must be an array");
  repository.reviews[selectedPR] = value;
});
jsonEditor("status-json", (value) => {
  object(value, "Status");
  currentCommit(true).status = value;
});
jsonEditor("checks-json", (value) => {
  object(value, "Checks");
  currentCommit(true).checks = value;
});
on("add-review", "click", () => {
  requireValid();
  const login = $("review-login").value.trim();
  if (!login) throw new Error("Enter a reviewer login.");
  repository.reviews[selectedPR] ??= [];
  repository.reviews[selectedPR].push({
    user: { login },
    state: $("review-state").value,
  });
  syncJSON();
  renderEditor();
});
document.querySelectorAll("[data-status]").forEach((button) =>
  button.addEventListener("click", () => {
    try {
      requireValid();
      const status = currentCommit(true).status;
      status.state = button.dataset.status;
      if (!Array.isArray(status.statuses) || !status.statuses.length)
        status.statuses = [{ context: "ci", description: "", target_url: "" }];
      for (const entry of status.statuses) entry.state = status.state;
      syncJSON();
      renderEditor();
    } catch (error) {
      notice(error.message, true);
    }
  }),
);
on("add-check", "click", () => {
  requireValid();
  const name = $("check-name").value.trim();
  if (!name) throw new Error("Enter a check name.");
  const checks = currentCommit(true).checks;
  if (!Array.isArray(checks.check_runs)) checks.check_runs = [];
  const result = $("check-result").value;
  const check = {
    name,
    status: result === "pending" ? "in_progress" : "completed",
    conclusion: result === "pending" ? null : result,
    html_url: "",
  };
  const index = checks.check_runs.findIndex((item) => item.name === name);
  if (index === -1) checks.check_runs.push(check);
  else checks.check_runs[index] = { ...checks.check_runs[index], ...check };
  checks.total_count = checks.check_runs.length;
  syncJSON();
  renderEditor();
});

function markFaultDirty() {
  faultDirty = true;
  $("fault-dirty").textContent = "Unsaved rules";
}
on("faults-json", "input", markFaultDirty);
on("fault-form", "submit", (e) => {
  e.preventDefault();
  const rules = JSON.parse($("faults-json").value);
  if (!Array.isArray(rules)) throw new Error("Rules must be an array.");
  const headers = JSON.parse($("fault-headers").value);
  const query = JSON.parse($("fault-query").value);
  object(headers, "Headers");
  object(query, "Query");
  const rule = {
    id: crypto.randomUUID(),
    method: "GET",
    path: $("fault-path").value.trim(),
    status: Number($("fault-status").value),
    delayMs: Number($("fault-delay").value),
    remaining:
      $("fault-times").value === "" ? null : Number($("fault-times").value),
    disconnect: $("fault-drop").checked,
    headers,
    query,
  };
  if ($("fault-override").checked) rule.body = $("fault-body").value;
  rules.push(rule);
  $("faults-json").value = pretty(rules);
  markFaultDirty();
});
on("save-faults", "click", async () => {
  const text = $("faults-json").value;
  const result = await api("control/faults", "PUT", JSON.parse(text));
  if (text === $("faults-json").value) {
    faultDirty = false;
    $("faults-json").value = pretty(result);
    $("fault-dirty").textContent = "Saved";
  }
  notice("Fault rules saved. Matching GitHub requests will use them.");
});
on("clear-faults", "click", () => {
  $("faults-json").value = "[]";
  markFaultDirty();
});
on("reload-faults", "click", async () => {
  if (faultDirty && !confirm("Discard unsaved fault rules?")) return;
  const state = await api("control/state");
  $("faults-json").value = pretty(state.faults);
  faultDirty = false;
  $("fault-dirty").textContent = "Live rules";
});

window.addEventListener("beforeunload", (e) => {
  if (dirty || faultDirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});
const endpoint = new URL("api", location.href).href;
$("endpoint").textContent = endpoint;
$("setup").textContent =
  `DRONERD_GITHUB_API_BASE_URL=${endpoint}\nGITHUB_TOKEN=mock\n\nRestart dronerd with these environment variables.`;
refresh();
setInterval(refresh, 3000);
