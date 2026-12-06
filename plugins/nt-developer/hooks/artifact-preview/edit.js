(() => {
  const GRID = 8;
  const MIN_ZONE = 16;
  const base = JSON.parse(document.getElementById("artifact-data").textContent);
  const next = structuredClone(base);
  let saving = false;

  const style = document.createElement("style");
  style.textContent = `
    [data-zone] > rect:first-child { pointer-events: all; cursor: move; }
    [data-node] { cursor: move; }
    .edit-handle { fill: #fff; stroke: #2563eb; stroke-width: 2; cursor: grab; }
    .edit-banner { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 10; padding: 8px 14px; border-radius: 6px; background: #1f2937; color: #fff; font: 14px sans-serif; }
  `;
  document.head.appendChild(style);

  const snap = (v) => Math.round(v / GRID) * GRID;
  const inside = (box, zone) => box.x >= zone.x && box.y >= zone.y && box.x + box.w <= zone.x + zone.w && box.y + box.h <= zone.y + zone.h;

  /**
   * 組み立てた図が描いた箱の位置と大きさ。層の箱は JSON に座標が無いので描いた位置を使う。
   */
  function nodeBox(svg, index) {
    const g = svg.querySelector(`[data-node="${index}"]`);
    return { x: Number(g.dataset.x), y: Number(g.dataset.y), w: Number(g.dataset.w), h: Number(g.dataset.h) };
  }

  const placed = (box) => typeof box.x === "number";

  function banner(text) {
    const el = document.createElement("div");
    el.className = "edit-banner";
    el.textContent = text;
    document.body.appendChild(el);
  }

  async function save() {
    saving = true;
    banner("保存して組み立て直している…");
    const res = await fetch("/__save", { method: "POST", body: JSON.stringify({ base, next }) });
    if (res.ok) return location.reload();
    document.querySelectorAll(".edit-banner").forEach((el) => el.remove());
    banner(await res.text());
  }

  /**
   * 線の d から点の列を取り出す。
   */
  function points(path) {
    return [...path.getAttribute("d").matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
  }

  function svgPoint(svg, event) {
    const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
    return { x: p.x, y: p.y };
  }

  /**
   * 掴んでから離すまでを受け持つ。move は吸着前の移動量を受け、drop は動いたときだけ呼ぶ。
   */
  function drag(svg, event, move, drop) {
    if (saving) return;
    event.preventDefault();
    event.stopPropagation();
    const start = svgPoint(svg, event);
    let moved = false;
    const onMove = (e) => {
      const p = svgPoint(svg, e);
      moved = true;
      move(p.x - start.x, p.y - start.y);
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      if (moved) {
        drop();
        void save();
      }
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
  }

  /**
   * 層の箱は離した位置の並びに合わせて、層の中の順番だけを入れ替える。
   */
  function editLayerNode(svg, figure, g, layer) {
    const node = figure.nodes[Number(g.dataset.node)];
    const axis = figure.direction === "right" ? "y" : "x";
    const size = axis === "x" ? "w" : "h";
    const centerOf = (id) => {
      const box = nodeBox(svg, figure.nodes.findIndex((n) => n.id === id));
      return box[axis] + box[size] / 2;
    };
    g.addEventListener("pointerdown", (event) => {
      let shift = 0;
      drag(
        svg,
        event,
        (rx, ry) => {
          shift = axis === "x" ? rx : ry;
          g.setAttribute("transform", axis === "x" ? `translate(${rx},0)` : `translate(0,${ry})`);
        },
        () => {
          const at = (id) => centerOf(id) + (id === node.id ? shift : 0);
          layer.nodes = [...layer.nodes].sort((a, b) => at(a) - at(b));
        },
      );
    });
  }

  function editNode(svg, figure, g) {
    const node = figure.nodes[Number(g.dataset.node)];
    const layer = (figure.layers ?? []).find((l) => l.nodes.includes(node.id));
    if (layer) return editLayerNode(svg, figure, g, layer);
    g.addEventListener("pointerdown", (event) => {
      let dx = 0;
      let dy = 0;
      drag(
        svg,
        event,
        (rx, ry) => {
          dx = snap(node.x + rx) - node.x;
          dy = snap(node.y + ry) - node.y;
          g.setAttribute("transform", `translate(${dx},${dy})`);
        },
        () => {
          node.x += dx;
          node.y += dy;
        },
      );
    });
  }

  /**
   * 枠の矩形に全部収まる箱・内側の枠・曲がり角を、枠と一緒に動かす相手として集める。mod が位置を決める層の箱と囲みは動かさない。
   */
  function contents(svg, figure, index) {
    const zone = figure.zones[index];
    const nodes = (figure.nodes ?? []).map((n, i) => ({ n, i })).filter(({ n, i }) => placed(n) && inside(nodeBox(svg, i), zone));
    const zones = (figure.zones ?? []).map((z, i) => ({ z, i })).filter(({ z, i }) => i !== index && placed(z) && inside(z, zone));
    const via = (figure.edges ?? []).flatMap((e) => (e.via ?? []).filter(([x, y]) => inside({ x, y, w: 0, h: 0 }, zone)));
    const elements = [...nodes.map(({ i }) => svg.querySelector(`[data-node="${i}"]`)), ...zones.map(({ i }) => svg.querySelector(`[data-zone="${i}"]`))];
    return { boxes: [...nodes.map(({ n }) => n), ...zones.map(({ z }) => z)], via, elements };
  }

  function editZone(svg, figure, g) {
    const index = Number(g.dataset.zone);
    const zone = figure.zones[index];
    if (!placed(zone)) return;
    const rect = g.querySelector("rect");
    rect.addEventListener("pointerdown", (event) => {
      const moving = contents(svg, figure, index);
      let dx = 0;
      let dy = 0;
      drag(
        svg,
        event,
        (rx, ry) => {
          dx = snap(zone.x + rx) - zone.x;
          dy = snap(zone.y + ry) - zone.y;
          [g, ...moving.elements].forEach((el) => el.setAttribute("transform", `translate(${dx},${dy})`));
        },
        () => {
          [zone, ...moving.boxes].forEach((box) => {
            box.x += dx;
            box.y += dy;
          });
          moving.via.forEach((p) => {
            p[0] += dx;
            p[1] += dy;
          });
        },
      );
    });
    const handle = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    handle.setAttribute("class", "edit-handle");
    handle.setAttribute("width", "10");
    handle.setAttribute("height", "10");
    const place = (w, h) => {
      handle.setAttribute("x", String(zone.x + w - 5));
      handle.setAttribute("y", String(zone.y + h - 5));
    };
    place(zone.w, zone.h);
    g.appendChild(handle);
    handle.addEventListener("pointerdown", (event) => {
      let w = zone.w;
      let h = zone.h;
      drag(
        svg,
        event,
        (rx, ry) => {
          w = Math.max(MIN_ZONE, snap(zone.w + rx));
          h = Math.max(MIN_ZONE, snap(zone.h + ry));
          rect.setAttribute("width", String(w));
          rect.setAttribute("height", String(h));
          place(w, h);
        },
        () => {
          zone.w = w;
          zone.h = h;
        },
      );
    });
  }

  /**
   * 線の両端以外の点を曲がり角として掴めるようにする。動かしたら角の列をそのまま via に書く。
   */
  function editEdge(svg, figure, path) {
    const edge = figure.edges[Number(path.dataset.edge)];
    const corners = points(path).slice(1, -1);
    corners.forEach((corner, i) => {
      const handle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      handle.setAttribute("class", "edit-handle");
      handle.setAttribute("r", "5");
      handle.setAttribute("cx", String(corner.x));
      handle.setAttribute("cy", String(corner.y));
      svg.appendChild(handle);
      handle.addEventListener("pointerdown", (event) => {
        let x = corner.x;
        let y = corner.y;
        drag(
          svg,
          event,
          (rx, ry) => {
            x = snap(corner.x + rx);
            y = snap(corner.y + ry);
            handle.setAttribute("cx", String(x));
            handle.setAttribute("cy", String(y));
          },
          () => {
            edge.via = corners.map((c, j) => (j === i ? [x, y] : [c.x, c.y]));
            delete edge.fromSide;
            delete edge.toSide;
          },
        );
      });
    });
  }

  document.querySelectorAll("svg[data-figure]").forEach((svg) => {
    const figure = next.figures[Number(svg.dataset.figure)];
    svg.querySelectorAll("[data-zone]").forEach((g) => editZone(svg, figure, g));
    svg.querySelectorAll("[data-node]").forEach((g) => editNode(svg, figure, g));
    svg.querySelectorAll("path[data-edge]").forEach((path) => editEdge(svg, figure, path));
  });
})();
