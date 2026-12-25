import { flushSync } from 'react-dom';

/** The new light spreads in a circle from the button that was pressed, as on the site. */
export function changeTone(from: Element | null, apply: () => void) {
  const start = document.startViewTransition?.bind(document);
  if (!start || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
  const box = from?.getBoundingClientRect();
  const x = box ? box.x + box.width / 2 : innerWidth, y = box ? box.y + box.height / 2 : 0;
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const root = document.documentElement;
  root.dataset.toning = '';
  const change = start(() => flushSync(apply));
  change.ready.then(() => root.animate({ clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${far}px at ${x}px ${y}px)`] },
    { duration: 750, easing: 'cubic-bezier(.76,0,.24,1)', pseudoElement: '::view-transition-new(root)' })).catch(() => {});
  change.finished.finally(() => delete root.dataset.toning);
}
