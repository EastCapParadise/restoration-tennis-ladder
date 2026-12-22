/* Desktop nav "More" menu. Loaded on every page with the site header.
   Opens on click, like My Ladder; closes on a second click, a click or Tab
   elsewhere, or Escape. Styles: design.css, SITE HEADER / NAV. */
(function () {
  const more = document.querySelector(".nav-more");
  if (!more) return;
  const btn = more.querySelector(".nav-more-btn");
  const isOpen = () => btn.getAttribute("aria-expanded") === "true";
  const setOpen = (open) => btn.setAttribute("aria-expanded", String(open));

  btn.addEventListener("click", () => setOpen(!isOpen()));
  document.addEventListener("click", (e) => { if (!more.contains(e.target)) setOpen(false); });
  more.addEventListener("focusout", (e) => {
    if (e.relatedTarget && !more.contains(e.relatedTarget)) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !isOpen()) return;
    if (more.contains(document.activeElement)) btn.focus();
    setOpen(false);
  });
}());
