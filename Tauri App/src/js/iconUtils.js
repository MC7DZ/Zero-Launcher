// Shared helpers for instance icons and the icon library
// (<Zero Launcher>/icons/library/ — every icon the user has added, reusable
// for any instance).

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

export const listIconLibrary = () => invoke('list_icon_library');
export const addIconToLibrary = (dataUrl) => invoke('add_icon_to_library', { dataUrl });
export const removeIconFromLibrary = (id) => invoke('remove_icon_from_library', { id });

export function iconFileUrl(path) {
  const toUrl = window.__TAURI__?.core?.convertFileSrc;
  return typeof toUrl === 'function' ? toUrl(path) : path;
}

// Draws any image the webview can decode (a data: URL) onto a transparent
// square canvas, keeping its aspect ratio, and returns a PNG data: URL — the
// only format the backend stores and puts into shortcut icons.
export function toSquarePngDataUrl(srcDataUrl, size = 256) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const w = img.naturalWidth || size;
        const h = img.naturalHeight || size;
        const scale = Math.min(size / w, size / h);
        const dw = w * scale;
        const dh = h * scale;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
        resolve(canvas.toDataURL('image/png'));
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => reject(new Error('Could not decode the icon image'));
    img.src = srcDataUrl;
  });
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Unreadable file')));
    reader.onerror = () => reject(reader.error || new Error('Unreadable file'));
    reader.readAsDataURL(file);
  });
}

// Picked image file → square PNG → added to the library. Returns { id, path }.
export async function fileToLibraryIcon(file) {
  const png = await toSquarePngDataUrl(await readFileAsDataUrl(file));
  return addIconToLibrary(png);
}

// Fills `container` with one button per library icon, inserted before
// `beforeEl` (or appended). Clicking a button calls onPick(icon); the small ×
// removes the icon from the library and calls onRemoved(icon).
export async function renderLibraryButtons(container, { beforeEl = null, activeId = null, onPick, onRemoved } = {}) {
  if (!container) return [];
  container.querySelectorAll('.creator-icon-option[data-library-id]').forEach(b => b.remove());
  let icons = [];
  try { icons = await listIconLibrary(); } catch (_) { icons = []; }
  for (const icon of icons) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'creator-icon-option icon-lib-option';
    btn.dataset.libraryId = icon.id;
    btn.title = 'Added icon';
    if (icon.id === activeId) btn.classList.add('active');
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.src = iconFileUrl(icon.path);
    btn.appendChild(img);
    const x = document.createElement('span');
    x.className = 'icon-lib-remove';
    x.title = 'Remove from library';
    x.textContent = '×';
    x.addEventListener('click', async (e) => {
      e.stopPropagation();
      try { await removeIconFromLibrary(icon.id); } catch (_) {}
      btn.remove();
      if (typeof onRemoved === 'function') onRemoved(icon);
    });
    btn.appendChild(x);
    btn.addEventListener('click', () => {
      if (typeof onPick === 'function') onPick(icon, btn);
    });
    container.insertBefore(btn, beforeEl && beforeEl.parentNode === container ? beforeEl : null);
  }
  return icons;
}
