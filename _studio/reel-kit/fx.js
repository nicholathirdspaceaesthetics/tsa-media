/* Effects builder shared by the studio preview and the renderer. STICKERS is injected at build time. */
const FX = (function () {
  const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // *word* becomes the one emphasised word (italic, bronze on captions)
  const emph = s => esc(s).replace(/\*([^*]+)\*/g, "<em>$1</em>");
  const svg = (d, col, w) => `<svg viewBox="0 0 120 120" fill="none" stroke="${col || "#FBF8F3"}" stroke-width="${w || 2.6}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const CLOUD = `<svg viewBox="0 0 200 150" aria-hidden="true"><path fill="rgba(251,248,243,.95)" stroke="#FBF8F3" stroke-width="1.5" d="M44 96c-17 0-27-13-22-27 4-11 16-16 26-12 3-17 20-27 37-22 11-13 35-13 45 2 17-5 35 7 33 25 15 3 21 20 13 33-7 11-21 15-32 10-7 13-24 18-37 10-13 10-33 8-42-4-8 5-18 3-21-15z"/><circle cx="48" cy="118" r="7" fill="rgba(251,248,243,.95)"/><circle cx="34" cy="138" r="4.5" fill="rgba(251,248,243,.95)"/></svg>`;
  const MARK = {
    arrow: '<path d="M10 150C40 80 90 40 170 30"/><path d="M146 12l26 18-20 24"/>',
    underline: '<path d="M8 120c50-12 110-14 180-4"/><path d="M30 140c40-8 90-9 130-4"/>',
    circle: '<path d="M170 40C140 6 60 2 26 34-6 66 6 132 56 150c50 18 120 2 134-44 10-34-14-66-54-76"/>'
  };
  const DUR = { pov: 3200, thought: 2600, speech: 2600, icon: 2600, statement: 3400, sticker: 1800, marker: 2200, caption: 3000, flash: 500, fade: 1700, logo: 3200, punch: 1800, slowmo: 2600 };
  const LABEL = { pov: "POV hook", thought: "Thought bubble", speech: "Speech bubble", icon: "Info icon", statement: "Statement", sticker: "Emoji pop", marker: "Marker", caption: "Caption", punch: "Punch-in", slowmo: "Slow-mo", fade: "Fade", logo: "Logo stamp", flash: "Music hit" };
  function node(e) {
    const el = document.createElement("div");
    el.className = "fx fx-" + e.k;
    if (e.k === "pov") el.innerHTML = emph(e.text || "POV: you finally booked the consultation");
    else if (e.k === "thought") el.innerHTML = `<div class="b">${emph(e.text || "wait… what's actually in it?")}</div><i class="d1"></i><i class="d2"></i>`;
    else if (e.k === "speech") el.innerHTML = `<div class="b">${emph(e.text || "can I ask you something?")}</div>`;
    else if (e.k === "sticker") {
      const s = (typeof STICKERS !== "undefined" && STICKERS[e.sticker]) || STICKERS.sparkles;
      el.innerHTML = svg(s.d, "#FBF8F3", 2.4);
      const spot = [["8%", "30%"], ["66%", "18%"], ["62%", "58%"], ["10%", "60%"]][(e.spot || 0) % 4];
      el.style.left = spot[0]; el.style.top = spot[1];
    }
    else if (e.k === "icon") {
      const ic = (typeof ICONS !== "undefined" && ICONS[e.icon]) || ICONS.calendar;
      el.innerHTML = `<span class="ic"><svg viewBox="0 0 120 120" fill="none" stroke="#5F4325" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ic.d.replace('fill="currentFill"', 'fill="#FBF8F3"').replace('fill="currentStroke"', 'fill="#5F4325"')}</svg></span><span>${esc(e.text || ic.name)}</span>`;
    }
    else if (e.k === "statement") el.innerHTML = emph(e.text || "Good skin is built *slowly*");
    else if (e.k === "marker") el.innerHTML = `<svg viewBox="0 0 200 160" fill="none" stroke="#FBF8F3" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">${MARK[e.mark] || MARK.arrow}</svg>`;
    else if (e.k === "caption") el.innerHTML = `<span class="plate">${emph(e.text || "the honest answer is *consistency*")}</span>`;
    else if (e.k === "logo") el.innerHTML = `<img src="${e.logo || "logo-cream.svg"}" alt="Third Space Aesthetics"><span>${esc(e.text || "Book a skin consultation")}</span>`, el.classList.add("scrim");
    else if (e.k === "flash" || e.k === "fade") {}
    else return null;
    return el;
  }
  // Live preview: show one effect on a stage for its duration.
  function play(stage, e, onEnd) {
    const layer = stage.querySelector(".fxl"), media = stage.querySelector(".media");
    if (e.k === "punch") { media.classList.add("punch"); setTimeout(() => { media.classList.remove("punch"); onEnd && onEnd(); }, DUR.punch); return; }
    if (e.k === "slowmo") {
      const chip = document.createElement("div"); chip.className = "fx fx-chip"; chip.textContent = "Slow-mo"; layer.appendChild(chip);
      if (media.tagName === "VIDEO") media.playbackRate = 0.5; else media.classList.add("slow");
      setTimeout(() => { if (media.tagName === "VIDEO") media.playbackRate = 1; else media.classList.remove("slow"); chip.remove(); onEnd && onEnd(); }, DUR.slowmo);
      return;
    }
    const el = node(e); if (!el) return;
    layer.appendChild(el);
    setTimeout(() => { el.remove(); onEnd && onEnd(); }, DUR[e.k] || 2000);
  }
  return { node, play, DUR, LABEL, svg, emph, esc };
})();
