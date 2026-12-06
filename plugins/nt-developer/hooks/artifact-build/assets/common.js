// 列幅は閲覧者ごとの表示状態なので localStorage に置く（publish() には載せない）
function loadColWidths(tableId) {
  try {
    return JSON.parse(localStorage.getItem(`col-widths:${tableId}`) ?? "{}");
  } catch {
    return {};
  }
}

function saveColWidth(tableId, key, width) {
  try {
    const widths = loadColWidths(tableId);
    widths[key] = width;
    localStorage.setItem(`col-widths:${tableId}`, JSON.stringify(widths));
  } catch {
    // プライベートウィンドウ等で保存できない環境では幅の保持だけを諦める
  }
}

function addResizer(table, th) {
  const resizer = document.createElement("div");
  resizer.className = "col-resizer";
  th.appendChild(resizer);
  // mousedown の stopPropagation だけではドラッグ後の click が th へバブルしてソートが誤発動する。この click ハンドラを外すな
  resizer.addEventListener("click", (e) => e.stopPropagation());
  resizer.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = th.offsetWidth;
    let lastWidth = startWidth;
    resizer.classList.add("resizing");
    document.body.classList.add("resizing-col");
    const onMove = (moveEvent) => {
      lastWidth = Math.max(60, startWidth + (moveEvent.clientX - startX));
      th.style.width = lastWidth + "px";
    };
    const onUp = () => {
      resizer.classList.remove("resizing");
      document.body.classList.remove("resizing-col");
      saveColWidth(table.id, th.dataset.key, lastWidth);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// 見出しのクリックで並べ替え、右端のドラッグで列幅を変える。onSort を渡さなければ tbody の行をセルの文字で並べ替える
function enhanceTable(table, onSort) {
  const saved = loadColWidths(table.id);
  let sortKey = null;
  let sortDir = "asc";
  table.querySelectorAll("thead th[data-key]").forEach((th, index) => {
    if (saved[th.dataset.key]) th.style.width = saved[th.dataset.key] + "px";
    addResizer(table, th);
    if (th.dataset.sortable === "false") return;
    th.classList.add("sortable");
    th.addEventListener("click", () => {
      sortDir = sortKey === th.dataset.key && sortDir === "asc" ? "desc" : "asc";
      sortKey = th.dataset.key;
      table.querySelectorAll("thead th").forEach((t) => t.classList.remove("sorted"));
      th.classList.add("sorted");
      th.dataset.dir = sortDir === "asc" ? "▲" : "▼";
      if (onSort) return onSort(sortKey, sortDir);
      const body = table.tBodies[0];
      const rows = [...body.rows].sort((a, b) => {
        const av = a.cells[index]?.dataset.sort ?? a.cells[index]?.textContent ?? "";
        const bv = b.cells[index]?.dataset.sort ?? b.cells[index]?.textContent ?? "";
        const cmp = av !== "" && bv !== "" && !isNaN(av) && !isNaN(bv) ? Number(av) - Number(bv) : av.localeCompare(bv, "ja");
        return sortDir === "asc" ? cmp : -cmp;
      });
      rows.forEach((row) => body.appendChild(row));
    });
  });
}

document.querySelectorAll("table.enhance").forEach((table) => enhanceTable(table));
