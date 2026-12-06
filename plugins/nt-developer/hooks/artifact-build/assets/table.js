// 保存し直すページの元。描画で書き換わる前に、自分で書いた要素だけを取っておく（ビューアが差し込む要素を混ぜないため）
const PAGE_PARTS = [...document.querySelectorAll("[data-page]")].map((el) => (el.id === "artifact-votes" ? null : el.outerHTML));

const DATA = JSON.parse(document.getElementById("artifact-data").textContent);
const COLUMNS = DATA.columns;
const ROWS = DATA.rows;
const VOTES = JSON.parse(document.getElementById("artifact-votes")?.textContent ?? "{}");
const HAS_GROUPS = ROWS.some((r) => r.group !== undefined);
const COLSPAN = COLUMNS.length + (DATA.vote ? 1 : 0);

let searchTerm = "";
let activeGroup = "";
let activeChip = null;
let sortKey = null;
let sortDir = "asc";
let artifactApi = null;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function isEmpty(value) {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

function matchesChip(row, chip) {
  const value = row[chip.key];
  if (chip.empty) return isEmpty(value);
  if (Array.isArray(value)) return value.includes(chip.value);
  return value === chip.value;
}

function filtered() {
  const chip = (DATA.filters ?? [])[activeChip];
  const term = searchTerm.toLowerCase();
  return ROWS.filter((row) => {
    if (activeGroup && row.group !== activeGroup) return false;
    if (chip && !matchesChip(row, chip)) return false;
    if (term && !JSON.stringify(row).toLowerCase().includes(term)) return false;
    return true;
  });
}

function cell(row, column) {
  const value = row[column.key];
  if (column.kind === "number") return `<td class="num">${escapeHtml(value)}</td>`;
  if (column.kind === "ratio") {
    const width = Math.max(0, Math.min(100, Number(value) || 0));
    const detail = column.detail ? `<span class="ratio-detail">${escapeHtml(row[column.detail])}</span>` : "";
    return `<td><div class="ratio-bar"><div class="track"><div class="fill" style="width:${width}%"></div></div><span class="pct">${escapeHtml(value)}%</span></div>${detail}</td>`;
  }
  if (column.kind === "tags") {
    const tags = isEmpty(value) ? `<span class="tag none">${escapeHtml(column.emptyLabel ?? "なし")}</span>` : value.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join("");
    return `<td><div class="tags">${tags}</div></td>`;
  }
  if (column.kind === "note") return `<td class="note">${escapeHtml(value)}</td>`;
  const sub = column.sub && !isEmpty(row[column.sub]) ? `<span class="sub-name">${escapeHtml(row[column.sub])}</span>` : "";
  return `<td class="col-main"><span class="main-name">${escapeHtml(value)}</span>${sub}</td>`;
}

function voteCell(row) {
  const current = VOTES[row.id];
  const button = (value, label) =>
    `<button type="button" class="vote ${value}${current === value ? " on" : ""}" data-id="${escapeHtml(row.id)}" data-value="${value}" ${artifactApi ? "" : "disabled"}>${label}</button>`;
  return `<td class="vote-cell">${button("adopt", "採用")}${button("reject", "却下")}</td>`;
}

function sortValue(row, key) {
  if (key === "__vote") return VOTES[row.id] ?? "";
  const value = row[key];
  return Array.isArray(value) ? value.join(",") : value ?? "";
}

function renderTable() {
  let rows = filtered();
  if (sortKey) {
    rows = [...rows].sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv), "ja");
      return sortDir === "asc" ? cmp : -cmp;
    });
  }
  let lastGroup = null;
  const html = [];
  rows.forEach((row) => {
    if (HAS_GROUPS && row.group !== lastGroup) {
      lastGroup = row.group;
      const count = rows.filter((r) => r.group === row.group).length;
      html.push(`<tr class="group-header"><td colspan="${COLSPAN}"><span class="group-name">${escapeHtml(row.group)}</span><span class="group-meta">${count}件</span></td></tr>`);
    }
    html.push(`<tr>${COLUMNS.map((c) => cell(row, c)).join("")}${DATA.vote ? voteCell(row) : ""}</tr>`);
  });
  document.getElementById("tableBody").innerHTML = html.join("");
  document.getElementById("resultCount").textContent = `${rows.length} / ${ROWS.length} 件`;
  document.getElementById("emptyState").style.display = rows.length ? "none" : "block";
}

function populateControls() {
  const groupSelect = document.getElementById("groupSelect");
  if (HAS_GROUPS) {
    const groups = [...new Set(ROWS.map((r) => r.group))];
    groupSelect.innerHTML = `<option value="">全グループ</option>` + groups.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
    groupSelect.addEventListener("change", (e) => {
      activeGroup = e.target.value;
      renderTable();
    });
  } else {
    groupSelect.remove();
  }
  document.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const index = Number(chip.dataset.index);
      activeChip = activeChip === index ? null : index;
      document.querySelectorAll(".filter-chip").forEach((c) => c.classList.toggle("active", Number(c.dataset.index) === activeChip));
      renderTable();
    });
  });
  document.getElementById("searchInput").addEventListener("input", (e) => {
    searchTerm = e.target.value;
    renderTable();
  });
}

// Artifact ツールが公開時に付ける外枠。ページ自身が保存し直すときも同じ形で送る
const SHELL_HEAD = '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;box-sizing:border-box;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}html{scroll-padding-top:env(safe-area-inset-top,0px)}body{margin:0;padding:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#faf9f5;color:#141413}img{max-width:100%}[hidden]:not([hidden=until-found i]){display:none!important}</style></head><body>';

function buildPage() {
  const votes = JSON.stringify(VOTES).replace(/</g, "\\u003c");
  const votesScript = `<script type="application/json" id="artifact-votes" data-page>${votes}<\/script>`;
  return SHELL_HEAD + PAGE_PARTS.map((part) => part ?? votesScript).join("\n") + "</body></html>";
}

function setVoteNote(text) {
  document.getElementById("voteNote").textContent = text;
}

async function vote(id, value) {
  const before = VOTES[id];
  if (before === value) delete VOTES[id];
  else VOTES[id] = value;
  renderTable();
  try {
    // 成功すると開いている全員の画面が新しい版で読み込み直される
    await artifactApi.publish(buildPage());
  } catch (err) {
    if (before === undefined) delete VOTES[id];
    else VOTES[id] = before;
    // conflict は他の人の保存が先に入っただけで、画面はその版で読み込み直される
    if (err?.code === "conflict") return;
    if (["not_writer", "not_granted", "not_declared", "consent_required", "capability_disabled", "capability_removed"].includes(err?.code)) {
      artifactApi = null;
      setVoteNote("このページは閲覧のみのため、判定を変えられません。");
    } else {
      setVoteNote("保存できませんでした。時間をおいてもう一度押してください。");
    }
    renderTable();
  }
}

populateControls();
enhanceTable(document.getElementById("dataTable"), (key, dir) => {
  sortKey = key;
  sortDir = dir;
  renderTable();
});
renderTable();

if (DATA.vote) {
  document.getElementById("tableBody").addEventListener("click", (e) => {
    const button = e.target.closest("button.vote");
    if (button && artifactApi) vote(button.dataset.id, button.dataset.value);
  });
  window.claude?.use("artifact").then((api) => {
    if (!api) return setVoteNote("このページは閲覧のみのため、判定を変えられません。");
    artifactApi = api;
    renderTable();
  });
}
