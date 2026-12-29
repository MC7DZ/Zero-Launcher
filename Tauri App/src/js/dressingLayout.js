// Dressing Room layout: the equipped card goes first, and cards glide whenever
// they change position.

import { redrawCards } from './skinCards3d.js';

const MOVE_MS = 450;

const cardKey = (el) => el.dataset.skinId ? `s:${el.dataset.skinId}`
  : el.dataset.capeId ? `c:${el.dataset.capeId}`
  : el.classList.contains('dressing-room-add-card') ? 'add' : 'none';

function watchGrid(grid) {
  const positions = new Map(); // survives the grid being rebuilt

  // Uses CSS `order`, so card elements (and their canvases) are never moved.
  const sort = () => {
    const add = grid.querySelector('.dressing-room-add-card');
    if (add && add.style.order !== '-2') add.style.order = '-2';
    grid.querySelectorAll('.dressing-room-skin-card').forEach((c) => {
      const order = c.classList.contains('equipped') ? '-1' : '0';
      if (c.style.order !== order) c.style.order = order;
    });
  };

  const animate = () => {
    if (!grid.offsetWidth) return; // hidden tab: keep the old positions
    const still = document.documentElement.classList.contains('no-ui-animations');
    grid.querySelectorAll('.dressing-room-skin-card, .dressing-room-add-card').forEach((el) => {
      const key = cardKey(el);
      const now = { x: el.offsetLeft, y: el.offsetTop };
      const before = positions.get(key);
      positions.set(key, now);
      if (still || !before || (before.x === now.x && before.y === now.y)) return;
      // The equipped card passes over the others, so its trip is easy to follow.
      const zIndex = el.classList.contains('equipped') ? 2 : 1;
      // If it is still gliding, carry on from where it is instead of jumping.
      const current = getComputedStyle(el).transform;
      const offset = current === 'none' ? { m41: 0, m42: 0 } : new DOMMatrix(current);
      el.getAnimations().filter((a) => a.id === 'glide').forEach((a) => a.cancel());
      const glide = el.animate(
        [
          { transform: `translate(${before.x - now.x + offset.m41}px, ${before.y - now.y + offset.m42}px)`, zIndex },
          { transform: 'translate(0, 0)', zIndex },
        ],
        { duration: MOVE_MS, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' }
      );
      glide.id = 'glide';
    });
  };

  const update = () => { sort(); animate(); redrawCards(); };
  new MutationObserver(update).observe(grid, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'],
  });
  new ResizeObserver(animate).observe(grid);
}

export function initDressingLayout() {
  const overlay = document.getElementById('dressing-room-overlay');
  if (!overlay || overlay.dataset.layoutBound) return;
  overlay.dataset.layoutBound = '1';
  overlay.querySelectorAll('.dressing-room-section > .dressing-room-grid').forEach(watchGrid);
}
