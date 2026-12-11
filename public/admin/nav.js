/** Shared by app.js/dashboard.js/onboarding.js — the company a user picked on one console page should still be selected when they land on another, instead of silently resetting to ACR (a real mix-up risk across ACR/GT/HH). URL ?company= wins (so a link can force a specific company), then the last one stored locally, then ACR. */
window.getCompany = function (fallback) {
  return new URLSearchParams(location.search).get("company") || localStorage.getItem("company") || fallback || "ACR";
};
window.setCompany = function (code) {
  localStorage.setItem("company", code);
};

(function () {
  const sidebar = document.getElementById("sidebar");
  const toggle = document.getElementById("navToggle");
  const overlay = document.getElementById("sidebarOverlay");
  if (!sidebar) return;

  document.querySelectorAll(".nav-link").forEach((a) => {
    if (a.dataset.page && a.dataset.page === document.body.dataset.page) a.classList.add("active");
  });

  function setOpen(isOpen) {
    sidebar.classList.toggle("open", isOpen);
    if (overlay) overlay.classList.toggle("open", isOpen);
    sidebar.setAttribute("aria-hidden", String(!isOpen));
    sidebar.querySelectorAll(".nav-link").forEach((a) => a.tabIndex = isOpen ? 0 : -1);
    if (toggle) {
      toggle.setAttribute("aria-expanded", String(isOpen));
      toggle.setAttribute("aria-label", isOpen ? "Close menu" : "Open menu");
    }
  }

  // Only the off-canvas (mobile) breakpoint ever hides the sidebar via
  // transform, so only there does it need aria-hidden/-1 tabindex; on a wide
  // viewport it's always visible and always reachable.
  const isNarrow = () => window.matchMedia("(max-width: 1024px)").matches;
  if (isNarrow()) setOpen(false);

  if (toggle) {
    toggle.addEventListener("click", () => setOpen(!sidebar.classList.contains("open")));
  }
  if (overlay) overlay.addEventListener("click", () => setOpen(false));
  sidebar.querySelectorAll(".nav-link").forEach((a) => a.addEventListener("click", () => setOpen(false)));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sidebar.classList.contains("open")) setOpen(false);
  });
  window.addEventListener("resize", () => {
    if (!isNarrow()) setOpen(true); // back to the always-visible desktop sidebar
  });
})();
