/**
 * Movement that CSS cannot start by itself. Everything here is decoration: with
 * reduced motion, or in a browser without the API, the final state shows at once.
 */

const ENTER_MS = 900;

export const isReduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

let entering = 0;

/**
 * Marks a page as just opened, so its content animates in. Call the returned
 * function once the data is in. Background refreshes happen outside this window
 * and therefore never replay the animation.
 */
export function enter(view) {
  const turn = ++entering;
  document.querySelectorAll('[data-entering]').forEach((el) => el.removeAttribute('data-entering'));
  view.dataset.entering = '';
  return () => setTimeout(() => {
    if (turn === entering) view.removeAttribute('data-entering');
  }, ENTER_MS);
}

/** Counts whole numbers up from zero. Text stays final until the first frame. */
export function countUp(elements, duration = 700) {
  if (isReduced()) return;
  const targets = [...elements]
    .map((el) => ({ el, text: el.textContent, end: Number(el.textContent) }))
    .filter(({ end }) => Number.isInteger(end) && end > 0);
  let start;
  const frame = (now) => {
    start ??= now;
    const t = Math.min((now - start) / duration, 1);
    for (const { el, text, end } of targets) el.textContent = t < 1 ? Math.round(end * (1 - (1 - t) ** 3)) : text;
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/** Sections below the fold appear the first time they are scrolled to. */
export function revealOnScroll(sections) {
  if (isReduced() || !('IntersectionObserver' in window)) return;
  const observer = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      target.dataset.reveal = 'seen';
      observer.unobserve(target);
    }
  }, { rootMargin: '0px 0px -18% 0px' });
  sections.forEach((section) => {
    if (section.dataset.reveal) return;
    section.dataset.reveal = 'waiting';
    observer.observe(section);
  });
}

/** The new theme spreads out from the button that was pressed. */
export function themeReveal(button, apply) {
  if (isReduced() || !document.startViewTransition) {
    apply();
    return;
  }
  const { left, top, width, height } = button.getBoundingClientRect();
  const x = left + width / 2;
  const y = top + height / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.startViewTransition(apply).ready.then(
    () => document.documentElement.animate(
      { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 480, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
    ),
    () => {} // Skipped, for example in a background tab: the theme is applied anyway.
  );
}
