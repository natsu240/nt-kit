// ブラウザ上でそのまま評価させる検証関数。
// Artifact のプレビュー用に保存した一時HTMLファイルを file:// で開いた状態で実行し、戻り値のうち severity: "error" が0件になるまで publish 前に直せ。
() => {
  // 閉じたトグルの中の図は大きさが測れないので、開いてから測る。
  document.querySelectorAll('details').forEach((d) => { d.open = true; });
  const issues = [];
  const SAMPLE_COUNT = 24;
  const CENTER_TOLERANCE = 2;
  const PATH_END_MARGIN = 6;
  // これを超える面積のノードは器（グループ枠・背景）として扱い、矢印の着地先の候補から外す。
  const CONTAINER_AREA_RATIO = 0.25;
  const MIN_SPILL_RATIO = 0.4;
  // 線の座標の丸めの誤差。これ以下のずれは同じ線上、これ以下の重なりは端の接触とみなす。
  const LINE_TOLERANCE = 1;

  const samplePoints = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'line') {
      const x1 = parseFloat(el.getAttribute('x1'));
      const y1 = parseFloat(el.getAttribute('y1'));
      const x2 = parseFloat(el.getAttribute('x2'));
      const y2 = parseFloat(el.getAttribute('y2'));
      return Array.from({ length: SAMPLE_COUNT + 1 }, (_, i) => {
        const t = i / SAMPLE_COUNT;
        return { x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t };
      });
    }
    if (typeof el.getTotalLength !== 'function') {
      return [];
    }
    const length = el.getTotalLength();
    if (!length) {
      return [];
    }
    return Array.from({ length: SAMPLE_COUNT + 1 }, (_, i) => el.getPointAtLength((length * i) / SAMPLE_COUNT));
  };

  const endPoint = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'line') {
      return { x: parseFloat(el.getAttribute('x2')), y: parseFloat(el.getAttribute('y2')) };
    }
    if (typeof el.getTotalLength !== 'function') {
      return null;
    }
    return el.getPointAtLength(el.getTotalLength());
  };

  const pointInBox = (point, box, margin = 0) =>
    point.x >= box.x - margin &&
    point.x <= box.x + box.width + margin &&
    point.y >= box.y - margin &&
    point.y <= box.y + box.height + margin;

  const boxOf = (el) => {
    try {
      return el.getBBox();
    } catch {
      return null;
    }
  };

  const areaOf = (box) => box.width * box.height;

  const boxesIntersect = (a, b) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  const boxDistance = (a, b) => {
    const dx = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width), 0);
    const dy = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height), 0);
    return Math.hypot(dx, dy);
  };

  const innerPadding = (inner, outer) =>
    Math.min(
      inner.x - outer.x,
      outer.x + outer.width - (inner.x + inner.width),
      inner.y - outer.y,
      outer.y + outer.height - (inner.y + inner.height)
    );

  // data-role の付け忘れで検査が空振りしないよう、塗りが無く線だけの矩形を計算後のスタイルからグループ枠と判定する。
  const isGroupBorder = (el) => {
    if (el.matches('[data-role="group-border"]')) {
      return true;
    }
    if (el.tagName.toLowerCase() !== 'rect') {
      return false;
    }
    const style = getComputedStyle(el);
    const unfilled = style.fill === 'none' || style.fill === 'rgba(0, 0, 0, 0)' || style.fillOpacity === '0';
    const stroked = style.stroke !== 'none' && style.strokeOpacity !== '0';
    return unfilled && stroked;
  };

  const findDefinedClasses = () => {
    const definedClasses = new Set();
    [...document.styleSheets].forEach((sheet) => {
      let rules;
      try {
        rules = [...sheet.cssRules];
      } catch {
        return;
      }
      rules.forEach((rule) => {
        rule.selectorText?.match(/\.[\w-]+/g)?.forEach((m) => definedClasses.add(m.slice(1)));
      });
    });
    return definedClasses;
  };

  const horizontalGaps = (svg) => {
    const wrapper = svg.parentElement;
    if (!wrapper) {
      return null;
    }
    const svgRect = svg.getBoundingClientRect();
    if (!svgRect.width || !svgRect.height) {
      return null;
    }
    const wrapperRect = wrapper.getBoundingClientRect();
    const wrapperStyle = getComputedStyle(wrapper);
    return {
      left: svgRect.left - (wrapperRect.left + parseFloat(wrapperStyle.paddingLeft)),
      right: wrapperRect.right - parseFloat(wrapperStyle.paddingRight) - svgRect.right,
    };
  };

  document.querySelectorAll('svg').forEach((svg, svgIndex) => {
    const texts = [...svg.querySelectorAll('text')];
    // marker の矢じりは defs の中の図形なので経路として数えない。
    const paths = [...svg.querySelectorAll('path, line')].filter((el) => !el.closest('defs'));
    const icons = [...svg.querySelectorAll('use')]
      .map((el) => ({ el, box: boxOf(el) }))
      .filter((n) => n.box);
    // mask の矩形は描かれる図形ではないので数えない。
    const shapes = [...svg.querySelectorAll('rect, circle, ellipse')]
      .filter((el) => !el.closest('defs'))
      .map((el) => ({ el, box: boxOf(el), border: isGroupBorder(el) }))
      .filter((n) => n.box);
    const borders = shapes.filter((n) => n.border);
    const contentNodes = shapes.filter((n) => !n.border);
    const svgBox = boxOf(svg);
    const svgArea = svgBox ? areaOf(svgBox) : 0;

    const fontSizes = texts
      .map((t) => parseFloat(getComputedStyle(t).fontSize))
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const baseFont = fontSizes.length ? fontSizes[Math.floor(fontSizes.length / 2)] : 12;
    const MIN_NODE_GAP = baseFont * 1.2;
    const MIN_TEXT_PAD = baseFont * 0.4;
    const MIN_ICON_GAP = baseFont * 0.5;
    const MIN_TEXT_GAP = baseFont * 0.5;

    texts.forEach((textEl) => {
      const textBox = boxOf(textEl);
      if (!textBox) {
        return;
      }
      const overlapsAnyPath = paths.some((pathEl) => samplePoints(pathEl).some((point) => pointInBox(point, textBox)));
      if (overlapsAnyPath) {
        issues.push({ type: 'text-path-overlap', severity: 'warn', svg: svgIndex, text: textEl.textContent });
      }
    });

    // アイコンの getBBox は絵の大きさで箱より狭いので data-x・data-y・data-w・data-h の箱に着地させ、下から入る矢印は名前の高さ（data-foot）を足した下端に着地させる。
    const landingBox = ({ el, box }) => {
      if (el.tagName.toLowerCase() !== 'use') {
        return box;
      }
      const node = el.closest('[data-node]')?.dataset;
      const frame = node?.w ? { x: Number(node.x), y: Number(node.y), width: Number(node.w), height: Number(node.h) } : box;
      const foot = parseFloat(el.closest('[data-foot]')?.dataset.foot ?? '');
      return foot > 0 ? { ...frame, height: frame.height + foot } : frame;
    };
    // id を付けた枠と層は矢印の端に指定できるので、大きくても縁の近くを着地先にする。
    const endZones = [...svg.querySelectorAll('[data-zone][data-id] > rect:first-child, [data-layer][data-id] > rect:first-child')]
      .map((el) => boxOf(el))
      .filter(Boolean);
    const componentBoxes = [...contentNodes, ...icons]
      .filter((n) => !svgArea || areaOf(n.box) <= svgArea * CONTAINER_AREA_RATIO)
      .map(landingBox);
    const nearZoneEdge = (point, box) =>
      pointInBox(point, box, PATH_END_MARGIN) &&
      !pointInBox(point, {
        x: box.x + PATH_END_MARGIN,
        y: box.y + PATH_END_MARGIN,
        width: box.width - PATH_END_MARGIN * 2,
        height: box.height - PATH_END_MARGIN * 2,
      });
    // 矢尻の無い線（区切りの破線など）はどこにも着地しないので、矢印だけを見る。
    paths.filter((el) => el.hasAttribute('marker-end')).forEach((pathEl) => {
      const end = endPoint(pathEl);
      if (!end || Number.isNaN(end.x) || Number.isNaN(end.y)) {
        return;
      }
      const landed =
        componentBoxes.some((box) => pointInBox(end, box, PATH_END_MARGIN)) || endZones.some((box) => nearZoneEdge(end, box));
      if (!landed) {
        issues.push({ type: 'dangling-path-end', severity: 'error', svg: svgIndex, endX: end.x, endY: end.y });
      }
    });

    // d の点の列を区間に切り、縦横の区間だけを比べる（via で斜めになった区間は重なりを判定できないので外す）。
    const isHorizontal = ({ a, b }) => Math.abs(a.y - b.y) <= LINE_TOLERANCE;
    const isVertical = ({ a, b }) => Math.abs(a.x - b.x) <= LINE_TOLERANCE;
    const isStraight = (seg) => isHorizontal(seg) || isVertical(seg);
    const samePoint = (p, q) => Math.abs(p.x - q.x) <= LINE_TOLERANCE && Math.abs(p.y - q.y) <= LINE_TOLERANCE;
    const segmentsOf = (pathEl) => {
      const points = [...(pathEl.getAttribute('d') ?? '').matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
      return points.slice(1).map((b, i) => ({ a: points[i], b }));
    };
    const sameHeading = (s, t) =>
      isHorizontal(s) === isHorizontal(t) &&
      Math.sign(s.b.x - s.a.x) === Math.sign(t.b.x - t.a.x) &&
      Math.sign(s.b.y - s.a.y) === Math.sign(t.b.y - t.a.y);
    const lengthOf = ({ a, b }) => Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    // 同じ点から出て分かれ目まで同じ経路をたどる区間（枝分かれする矢印の幹）の数。分かれずに終わる・他の線の途中で終わる矢印は矢尻が他の線に重なるので 0 を返す。
    const trunkLength = (e, f) => {
      let i = 0;
      while (i < Math.min(e.length, f.length) && samePoint(e[i].a, f[i].a) && isStraight(e[i]) && isStraight(f[i])) {
        if (!samePoint(e[i].b, f[i].b)) {
          if (!sameHeading(e[i], f[i])) {
            return i;
          }
          const shorter = lengthOf(e[i]) < lengthOf(f[i]) ? e : f;
          return i + 1 < shorter.length ? i + 1 : 0;
        }
        i += 1;
      }
      return 0;
    };
    // 同じ点で終わり、手前で合流してから同じ経路をたどる区間（束ねて入る矢印の合流した後の1本）の数。末尾から数える。
    const reversed = (segments) => segments.map(({ a, b }) => ({ a: b, b: a })).reverse();
    const mergeLength = (e, f) => trunkLength(reversed(e), reversed(f));
    const span = (seg, axis) => [Math.min(seg.a[axis], seg.b[axis]), Math.max(seg.a[axis], seg.b[axis])];
    const sharedLength = (s, t) => {
      const axis = isHorizontal(s) ? 'x' : 'y';
      const other = axis === 'x' ? 'y' : 'x';
      if (isHorizontal(s) !== isHorizontal(t) || Math.abs(s.a[other] - t.a[other]) > LINE_TOLERANCE) {
        return 0;
      }
      const [s1, s2] = span(s, axis);
      const [t1, t2] = span(t, axis);
      return Math.min(s2, t2) - Math.max(s1, t1);
    };
    const crosses = (s, t) => {
      if (isHorizontal(s) === isHorizontal(t)) {
        return false;
      }
      const [h, v] = isHorizontal(s) ? [s, t] : [t, s];
      const [x1, x2] = span(h, 'x');
      const [y1, y2] = span(v, 'y');
      const x = v.a.x;
      const y = h.a.y;
      return x > x1 + LINE_TOLERANCE && x < x2 - LINE_TOLERANCE && y > y1 + LINE_TOLERANCE && y < y2 - LINE_TOLERANCE;
    };
    const edges = [...svg.querySelectorAll('path[data-edge]')].map((el) => ({ edge: el.dataset.edge, segments: segmentsOf(el) }));
    edges.forEach((e, i) => {
      edges.slice(i + 1).forEach((f) => {
        const trunk = trunkLength(e.segments, f.segments);
        const merge = mergeLength(e.segments, f.segments);
        const fromEnd = (segments, k) => segments.length - 1 - k;
        const pairs = e.segments
          .flatMap((s, m) =>
            f.segments.map((t, n) => ({
              s,
              t,
              inTrunk: (m === n && m < trunk) || (fromEnd(e.segments, m) === fromEnd(f.segments, n) && fromEnd(e.segments, m) < merge),
            }))
          )
          .filter(({ s, t, inTrunk }) => !inTrunk && isStraight(s) && isStraight(t))
          .map(({ s, t }) => [s, t]);
        const shared = Math.max(0, ...pairs.map(([s, t]) => sharedLength(s, t)));
        if (shared > LINE_TOLERANCE) {
          issues.push({ type: 'edge-overlap', severity: 'error', svg: svgIndex, edges: [e.edge, f.edge], length: Math.round(shared) });
          return;
        }
        if (pairs.some(([s, t]) => crosses(s, t))) {
          issues.push({ type: 'edge-crossing', severity: 'warn', svg: svgIndex, edges: [e.edge, f.edge] });
        }
      });
    });

    const usedClasses = new Set();
    svg.querySelectorAll('[class]').forEach((el) => el.classList.forEach((c) => usedClasses.add(c)));
    const definedClasses = findDefinedClasses();
    usedClasses.forEach((c) => {
      if (!definedClasses.has(c)) {
        issues.push({ type: 'undefined-class', severity: 'error', svg: svgIndex, class: c });
      }
    });

    // 文字を載せている器を DOM の入れ子ではなく幾何で選ぶ（<g> でラップしていない文字も対象に入り、入れ子の箱では内側のピルが相手になる）。
    const measureAgainstNodes = (textBox) => {
      let container = null;
      let spilled = null;
      const textArea = areaOf(textBox);
      contentNodes.forEach(({ box }) => {
        const pad = innerPadding(textBox, box);
        if (pad >= -CENTER_TOLERANCE) {
          if (!container || areaOf(box) < areaOf(container.box)) {
            container = { box, pad };
          }
          return;
        }
        if (!boxesIntersect(textBox, box)) {
          return;
        }
        const overlapWidth = Math.min(textBox.x + textBox.width, box.x + box.width) - Math.max(textBox.x, box.x);
        const overlapHeight = Math.min(textBox.y + textBox.height, box.y + box.height) - Math.max(textBox.y, box.y);
        const ratio = textArea ? (overlapWidth * overlapHeight) / textArea : 0;
        if (ratio >= MIN_SPILL_RATIO && (!spilled || ratio > spilled.ratio)) {
          spilled = { ratio, overflow: -pad };
        }
      });
      return { container, spilled };
    };

    texts.forEach((textEl) => {
      const textBox = boxOf(textEl);
      if (!textBox) {
        return;
      }
      const { container, spilled } = measureAgainstNodes(textBox);
      if (spilled) {
        issues.push({
          type: 'text-overflows-parent-rect',
          severity: 'error',
          svg: svgIndex,
          text: textEl.textContent,
          overflow: Math.round(spilled.overflow),
        });
        return;
      }
      if (container && container.pad < MIN_TEXT_PAD) {
        issues.push({
          type: 'tight-text-padding',
          severity: 'warn',
          svg: svgIndex,
          text: textEl.textContent,
          pad: Math.round(container.pad),
          min: Math.round(MIN_TEXT_PAD),
        });
      }
    });

    texts.forEach((textEl) => {
      const textBox = boxOf(textEl);
      if (!textBox) {
        return;
      }
      icons.forEach(({ el, box }) => {
        const iconHref = el.getAttribute('href') || el.getAttribute('xlink:href');
        if (boxesIntersect(textBox, box)) {
          issues.push({
            type: 'text-icon-overlap',
            severity: 'error',
            svg: svgIndex,
            text: textEl.textContent,
            icon: iconHref,
          });
          return;
        }
        const distance = boxDistance(textBox, box);
        if (distance < MIN_ICON_GAP) {
          issues.push({
            type: 'tight-icon-gap',
            severity: 'warn',
            svg: svgIndex,
            text: textEl.textContent,
            icon: iconHref,
            gap: Math.round(distance),
            min: Math.round(MIN_ICON_GAP),
          });
        }
      });
    });

    // getBBox の高さは行の高さで字の形より上下に広く、縦に積んだ名前と説明が交わるので、文字の大きさの高さに縮めて比べる。
    const glyphBox = (el) => {
      const box = boxOf(el);
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (!box || !(size > 0) || box.height <= size) {
        return box;
      }
      return { x: box.x, y: box.y + (box.height - size) / 2, width: box.width, height: size };
    };
    const textBoxes = texts.map((el) => ({ el, box: glyphBox(el) })).filter((n) => n.box);
    textBoxes.forEach((a, i) => {
      textBoxes.slice(i + 1).forEach((b) => {
        const pair = [a.el.textContent, b.el.textContent];
        if (boxesIntersect(a.box, b.box)) {
          issues.push({ type: 'text-overlap', severity: 'error', svg: svgIndex, texts: pair });
          return;
        }
        const sideBySide = a.box.y < b.box.y + b.box.height && b.box.y < a.box.y + a.box.height;
        const gap = boxDistance(a.box, b.box);
        if (sideBySide && gap < MIN_TEXT_GAP) {
          issues.push({ type: 'tight-text-gap', severity: 'warn', svg: svgIndex, texts: pair, gap: Math.round(gap), min: Math.round(MIN_TEXT_GAP) });
        }
      });
    });

    contentNodes.forEach((a, i) => {
      const boxA = a.box;
      contentNodes.slice(i + 1).forEach((b) => {
        const boxB = b.box;
        const spansX = boxA.x < boxB.x + boxB.width && boxB.x < boxA.x + boxA.width;
        const spansY = boxA.y < boxB.y + boxB.height && boxB.y < boxA.y + boxA.height;
        if (spansX && spansY) {
          return;
        }
        const gaps = [
          { axis: 'x', adjacent: spansY, gap: boxA.x < boxB.x ? boxB.x - (boxA.x + boxA.width) : boxA.x - (boxB.x + boxB.width) },
          { axis: 'y', adjacent: spansX, gap: boxA.y < boxB.y ? boxB.y - (boxA.y + boxA.height) : boxA.y - (boxB.y + boxB.height) },
        ];
        gaps.forEach(({ axis, adjacent, gap }) => {
          if (adjacent && gap >= 0 && gap < MIN_NODE_GAP) {
            issues.push({
              type: 'tight-node-gap',
              severity: 'warn',
              svg: svgIndex,
              axis,
              gap: Math.round(gap),
              min: Math.round(MIN_NODE_GAP),
            });
          }
        });
      });
    });

    borders.forEach(({ el, box }) => {
      const strokeWidth = parseFloat(getComputedStyle(el).strokeWidth) || 1;
      const outer = {
        x: box.x - strokeWidth,
        y: box.y - strokeWidth,
        width: box.width + strokeWidth * 2,
        height: box.height + strokeWidth * 2,
      };
      const inner = {
        x: box.x + strokeWidth,
        y: box.y + strokeWidth,
        width: Math.max(0, box.width - strokeWidth * 2),
        height: Math.max(0, box.height - strokeWidth * 2),
      };
      texts.forEach((textEl) => {
        const textBox = boxOf(textEl);
        if (!textBox) {
          return;
        }
        const insideOuter = boxesIntersect(textBox, outer);
        if (insideOuter && innerPadding(textBox, inner) < 0) {
          issues.push({ type: 'text-groupborder-overlap', severity: 'warn', svg: svgIndex, text: textEl.textContent });
          return;
        }
        const distance = insideOuter ? innerPadding(textBox, inner) : boxDistance(textBox, outer);
        if (distance < MIN_TEXT_PAD) {
          issues.push({
            type: 'tight-groupborder-padding',
            severity: 'warn',
            svg: svgIndex,
            text: textEl.textContent,
            gap: Math.round(distance),
            min: Math.round(MIN_TEXT_PAD),
          });
        }
      });
    });

    const gaps = horizontalGaps(svg);
    const isNarrowerThanWrapper = gaps !== null && gaps.left + gaps.right > CENTER_TOLERANCE;
    if (isNarrowerThanWrapper && Math.abs(gaps.left - gaps.right) > CENTER_TOLERANCE) {
      issues.push({
        type: 'svg-not-centered',
        severity: 'error',
        svg: svgIndex,
        left: Math.round(gaps.left),
        right: Math.round(gaps.right),
      });
    }
  });

  return issues;
};
