const tip = document.getElementById("tip");
document.querySelectorAll(".bar-row").forEach((row) => {
  row.addEventListener("mousemove", (e) => {
    tip.textContent = row.dataset.tip;
    tip.style.left = e.clientX + 14 + "px";
    tip.style.top = e.clientY + 14 + "px";
    tip.style.opacity = 1;
  });
  row.addEventListener("mouseleave", () => { tip.style.opacity = 0; });
});

const tocLinks = [...document.querySelectorAll("#toc a")];
const sections = [...document.querySelectorAll("section[id]")];
let clickedId = null;

function setActive(id) {
  tocLinks.forEach((a) => a.classList.toggle("active", a.getAttribute("href") === "#" + id));
}

// 見出しが画面上端から 120px 以内まで来た節のうち最後のものを「読んでいる節」とする。ページ末尾では最後の節
function updateActive() {
  if (clickedId || sections.length === 0) return;
  const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
  let current = sections[0].id;
  sections.forEach((s) => { if (s.getBoundingClientRect().top <= 120) current = s.id; });
  setActive(atBottom ? sections[sections.length - 1].id : current);
}

// 目次から飛んだ直後は、短い節でも押した節を強調したままにする
tocLinks.forEach((a) => a.addEventListener("click", () => {
  clickedId = a.getAttribute("href").slice(1);
  setActive(clickedId);
}));
["wheel", "touchstart", "keydown"].forEach((ev) => window.addEventListener(ev, () => { clickedId = null; }, { passive: true }));
window.addEventListener("scroll", updateActive, { passive: true });
updateActive();
