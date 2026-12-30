/* ═══════════════════════════════════════════════════════════════════
   ZeroLauncher — App Logic (single-file, no page modules)
   ═══════════════════════════════════════════════════════════════════ */

// ── Tauri API ──
// `invoke`/`listen` come from debug.js, which wraps the real Tauri ones so every
// IPC call is timed/logged, and which also starts the UI-freeze heartbeat,
// console/error capture and the other diagnostics (see src/js/debug.js).
import { invoke, listen, zlog } from './debug.js';

// ── Linux / WebKitGTK Performance Optimization Engine ──
const IS_WEBKIT_GTK = (
  /Linux|X11/i.test(navigator.userAgent) ||
  (/WebKit/i.test(navigator.userAgent) && !/Chrome/i.test(navigator.userAgent))
);
if (IS_WEBKIT_GTK) {
  document.documentElement.classList.add('is-webkit-gtk', 'is-linux');
  if (document.body) {
    document.body.classList.add('is-webkit-gtk', 'is-linux');
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      document.body.classList.add('is-webkit-gtk', 'is-linux');
    });
  }
}

// ── Loader icons (bundled by Vite) ──
import iconVanilla from '../assets/loaders/vanilla.png';
import iconFabric from '../assets/loaders/fabric.png';
import iconForge from '../assets/loaders/forge.png';
import iconNeoforge from '../assets/loaders/neoforge.png';
import iconQuilt from '../assets/loaders/quilt.png';
import iconModrinth from '../assets/icons/modrinth.png';
import iconModrinthActive from '../assets/icons/modrinth-active.png';
import iconCurseforge from '../assets/icons/curseforge.png';
import iconCurseforgeActive from '../assets/icons/curseforge-active.png';
import javaIconSvgRaw from '../assets/icons/java.svg?raw';
import defaultOfflineSkin from '../assets/default-offline-skin.png';
// "Unknown" placeholder skin — a question-mark-textured skin, bundled
// locally (not hotlinked) so it always loads reliably regardless of
// network access. Used anywhere the app shows a stand-in for "no real
// skin" (Anonymous Skin mode, offline fallback).
import unknownSkin from '../assets/unknown-skin.png';
import { initInstanceCreator } from './instanceCreator.js';
import { toSquarePngDataUrl, fileToLibraryIcon, renderLibraryButtons, iconFileUrl } from './iconUtils.js';
import { createDownloadFilesPanel } from './downloadFilesPanel.js';
let creatorApi = null;
// ── Native Click Sound Engine ──
let lastClickSoundTime = 0;

function playClickSound() {
  if (settings && settings.sound_effects_enabled === false) return;
  const now = performance.now();
  if (now - lastClickSoundTime < 25) return; // Prevent double-trigger distortion
  lastClickSoundTime = now;

  try {
    invoke('play_click_sound').catch(() => {});
  } catch (_) {}
}

// Selector-style controls (tabs, nav items, segmented buttons) where only one
// option is "on" at a time. Re-clicking the active one does nothing, so it
// should stay silent. Toggles, accordions and cards are intentionally excluded.
const SELECTOR_CONTROLS =
  '.settings-nav-btn, .pill-tab, .dressing-room-tab, .modpack-view-tab, ' +
  '.discover-loader-pill, .hypr-loader-btn, .skin-speed-btn, .content-type-segment, ' +
  '.discover-segment, .discover-source-btn, [role="tab"]';

function isAlreadySelected(el) {
  if (!el) return false;
  if (el.matches('input[type="radio"]') && el.checked) return true;
  if (el.getAttribute && el.getAttribute('aria-selected') === 'true') return true;
  if (el.matches('.instance-card') && el.classList.contains('selected')) return true;
  return el.matches(SELECTOR_CONTROLS) && el.classList.contains('active');
}

// ── Gentle Soft Switch Sound (for tabs, platform & segment switches) ──
// Played natively (like the normal click) instead of through WebAudio:
// WebKitGTK on Linux has no working WebAudio output in most setups, and
// WebView2's AudioContext starts suspended so the first sound was lost.
let lastSoftSwitchTime = 0;

function playSoftSwitchSound() {
  if (settings && settings.sound_effects_enabled === false) return;
  const now = performance.now();
  if (now - lastSoftSwitchTime < 35) return;
  lastSoftSwitchTime = now;

  try {
    // Fall back to the regular click if the native soft sound is unavailable.
    invoke('play_soft_sound').catch(() => { invoke('play_click_sound').catch(() => {}); });
  } catch (_) {}
}

function initClickSoundListener() {
  const handleInteraction = (e) => {
    const target = e.target;
    if (!target) return;
    const interactive = target.closest(
      'button, .btn-play, .btn-play-gear, .pill-tab, .skin-anim-btn, .skin-speed-btn, ' +
      '.dressing-room-tab, .troubleshoot-option-btn, .color-swatch, .color-live-chip, ' +
      '.overlay-close, input[type="checkbox"], input[type="radio"], select, ' +
      '.inst-hide-btn, .inst-fav-btn, .inst-favorite-btn, .inst-troubleshoot-btn, .instance-card, ' +
      '.preset-card, .mod-card, .discover-card, .accordion-section, .account-button, ' +
      '.btn-ghost, .btn-accent, .btn-secondary, .btn-danger, .btn-danger-outline, ' +
      '.btn-outline, .btn-small, .btn-sm, .full-palette-card, .quick-palette-plate, ' +
      'a[href], .tab-page nav button, [role="button"], [role="tab"], [role="checkbox"]'
    );
    if (interactive && !interactive.disabled && !interactive.classList.contains('disabled')) {
      // Quality of life: no click sound when pressing something that is
      // already the selected one (current settings section, tab, loader pill…).
      if (isAlreadySelected(interactive)) return;

      // Tabs, platform toggles, and content type / discover segments use a dedicated gentle, soft switch sound
      const isSwitchControl = interactive.closest('.pill-tab, .content-type-segment, .discover-segment, .discover-source-btn');
      if (isSwitchControl) {
        playSoftSwitchSound();
        return;
      }

      playClickSound();
    }
  };

  document.addEventListener('pointerdown', handleInteraction, { capture: true, passive: true });
}

// ── Custom Confirmation Modal for Instance Actions (Delete / Hide) ──
const INSTANCE_CONFIRM_SVGS = {
  delete: `<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>`,
  hide: `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>`,
  warning: `<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>`,
};

// Optional "also delete this instance's own data folder" toggle, shown on
// the Delete Instance confirm modal only. `onConfirm` receives whether the
// toggle was on so the caller can act on it — it's never read directly off
// the DOM outside this module.
//
// `dataToggle.disabled` (and a reason) is used for instances whose data
// folder *is* the shared default `.minecraft` folder: turning it on there
// would wipe every instance's data, not just this one, so the checkbox is
// force-disabled and forced off rather than merely defaulting to off.
function showInstanceConfirmModal({ type, title, message, confirmText, isDanger, dataToggle, onConfirm, onCancel }) {
  const overlay = document.getElementById('instance-confirm-overlay');
  const heading = document.getElementById('instance-confirm-heading');
  const icon = document.getElementById('instance-confirm-icon');
  const desc = document.getElementById('instance-confirm-desc');
  const actionBtn = document.getElementById('btn-instance-confirm-action');
  const cancelBtn = document.getElementById('btn-instance-confirm-cancel');
  const closeBtn = document.getElementById('btn-close-instance-confirm');
  const toggleWrap = document.getElementById('instance-confirm-data-toggle-wrap');
  const toggleRow = document.getElementById('instance-confirm-data-toggle-row');
  const toggleChk = document.getElementById('instance-confirm-data-checkbox');
  const toggleSub = document.getElementById('instance-confirm-data-toggle-sub');

  if (!overlay || !actionBtn) return;

  heading.textContent = title || 'Confirm Action';
  icon.innerHTML = INSTANCE_CONFIRM_SVGS[type] || INSTANCE_CONFIRM_SVGS.delete;
  if (isDanger) {
    icon.style.color = 'var(--danger, #ef4444)';
    actionBtn.className = 'btn-danger';
  } else {
    icon.style.color = 'var(--accent, #3b82f6)';
    actionBtn.className = 'btn-accent';
  }
  desc.textContent = message || '';
  actionBtn.textContent = confirmText || 'Confirm';

  // Defaults to off unless the caller explicitly asks for it to be on
  // (defaultChecked). Always resets state between invocations so a
  // previous modal's checked/unchecked state never bleeds into the next.
  if (dataToggle && dataToggle.show) {
    if (toggleWrap) toggleWrap.classList.remove('hidden');
    if (toggleChk) {
      // Pre-tick when the caller says so (e.g. instances with a dedicated
      // data directory where wiping it on delete is safe and expected).
      toggleChk.checked = !dataToggle.disabled && !!dataToggle.defaultChecked;
      toggleChk.disabled = !!dataToggle.disabled;
    }
    if (toggleRow) toggleRow.classList.toggle('disabled', !!dataToggle.disabled);
    if (toggleSub) {
      toggleSub.textContent = dataToggle.disabled
        ? (dataToggle.disabledReason || "Not available for this instance.")
        : (dataToggle.reason || "Mods, worlds, saves, configs and screenshots in this instance's own folder — permanently.");
    }
  } else {
    if (toggleWrap) toggleWrap.classList.add('hidden');
    if (toggleChk) {
      toggleChk.checked = false;
      toggleChk.disabled = false;
    }
    if (toggleRow) toggleRow.classList.remove('disabled');
  }

  const cleanup = () => {
    overlay.classList.add('hidden');
    actionBtn.onclick = null;
    if (cancelBtn) cancelBtn.onclick = null;
    if (closeBtn) closeBtn.onclick = null;
  };

  if (cancelBtn) {
    cancelBtn.onclick = () => {
      cleanup();
      if (onCancel) onCancel();
    };
  }
  if (closeBtn) {
    closeBtn.onclick = () => {
      cleanup();
      if (onCancel) onCancel();
    };
  }
  actionBtn.onclick = async () => {
    // Disabled implies "always off" regardless of what's checked.
    const deleteData = !!(dataToggle && dataToggle.show && !dataToggle.disabled && toggleChk && toggleChk.checked);
    cleanup();
    if (onConfirm) await onConfirm(deleteData);
  };

  overlay.classList.remove('hidden');
}

/**
 * Promise-based custom modal helper replacing native window.confirm()
 * entirely so the browser "JavaScript - http://localhost:1420" dialog never appears.
 */
function showConfirmDialog({ type = 'delete', title = 'Confirm Action', message = '', confirmText = 'Confirm', isDanger = false } = {}) {
  return new Promise((resolve) => {
    showInstanceConfirmModal({
      type,
      title,
      message,
      confirmText,
      isDanger,
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

// ── 3D Skin Viewer (skin3d) ──
import {
  Render,
  IdleAnimation,
  WalkingAnimation,
  RunningAnimation,
  WaveAnimation,
  CrouchAnimation,
  FlyingAnimation,
  HitAnimation,
  NameTagObject
} from 'skin3d';
import { createSkinCard, setCardsEquipment, renderSkinSnapshot } from './skinCards3d.js';
import { initDressingLayout } from './dressingLayout.js';
import { initDressingStage } from './dressingStage.js';
import { getSkinModel, setSkinModel, resolveSkinModel, dedupeSkins, applySkinNames, renameSkin, forgetSkin } from './skinStore.js';

// Default test skin
const SHOW_SKIN_URL = 'https://s.namemc.com/i/ab729cae898846de.png';
const SHOW_SKIN_NAMEMC_URL = 'https://namemc.com/skin/ab729cae898846de';

const LOADER_ICONS = {
  vanilla: iconVanilla,
  fabric: iconFabric,
  forge: iconForge,
  neoforge: iconNeoforge,
  quilt: iconQuilt,
};

// Set while Smart Java Detection is actively downloading/extracting a
// missing Java runtime (updated by the `java-install-progress` listener
// set up in initSettings). The launch-button timeout below watches this so
// it doesn't declare a launch "timed out" just because Java is still being
// installed in the background.
let javaInstallInProgress = false;

// Set while a pre-launch libraries/assets verify pass (see
// `launch-verify-status` events from the backend) is actively running for
// whichever instance is currently launching. Mirrors `javaInstallInProgress`
// above: the launch-button timeout watches this too, so a slow verify pass
// (re-downloading a broken library, say) is never mistaken for a hung
// launch — the timeout only starts counting once this goes back to false.
let launchVerifyInProgress = false;
let activeDownloadInProgress = false;
let lastDownloadActivityTime = 0;

function loaderIcon(loader) {
  const key = (loader || 'vanilla').toLowerCase();
  return LOADER_ICONS[key] || LOADER_ICONS.vanilla;
}

// The icon to show for an instance: its own icon if it has one, otherwise the
// loader logo. `withFolderIcon` additionally tries an `icon.png` inside the
// instance folder (older installs) before giving up — callers that use it must
// add an onerror fallback, see instanceIconErrAttr().
function instanceIconSrc(inst, withFolderIcon) {
  const fallback = loaderIcon(inst && inst.loader);
  const toUrl = window.__TAURI__?.core?.convertFileSrc;
  if (!inst || typeof toUrl !== 'function') return fallback;
  try {
    if (inst.icon) return toUrl(inst.icon);
    if (withFolderIcon && inst.directory) return toUrl(inst.directory + '/icon.png');
  } catch (_) { /* fall through to the loader logo */ }
  return fallback;
}

// onerror attribute (for innerHTML templates) that swaps a missing/broken
// instance icon back to the loader logo.
function instanceIconErrAttr(loader) {
  return `onerror="this.onerror=null;this.src='${loaderIcon(loader)}'"`;
}

// Same fallback for an <img> element built in code.
function setInstanceIconOnImg(img, inst) {
  const fallback = loaderIcon(inst && inst.loader);
  img.onerror = () => { img.onerror = null; img.src = fallback; };
  img.src = instanceIconSrc(inst);
}

async function setInstanceIconFromDataUrl(versionId, dataUrl) {
  const png = await toSquarePngDataUrl(dataUrl);
  return api.setInstanceIcon(versionId, { dataUrl: png });
}

async function setInstanceIconFromUrl(versionId, url) {
  const dataUrl = await api.fetchRemoteIcon(url);
  return setInstanceIconFromDataUrl(versionId, dataUrl);
}

// Discover → "Install modpack" downloads the pack first and then hands it to
// the creator's import step, which has no idea where the pack came from. This
// remembers the modpack's project icon (keyed by the downloaded file) so the
// imported instance can get it.
let pendingModpackIcon = null;

async function applyPendingModpackIcon(filePath, importResult) {
  const pending = pendingModpackIcon;
  if (!pending || !pending.url) return;
  // Same downloaded file (compare by file name so path formatting can't break it).
  const baseName = (p) => String(p || '').split(/[\\/]/).pop();
  if (pending.filePath !== filePath && baseName(pending.filePath) !== baseName(filePath)) return;
  pendingModpackIcon = null;
  const versionId = importResult && importResult.instance && importResult.instance.version_id;
  if (!versionId) return;
  try {
    await setInstanceIconFromUrl(versionId, pending.url.replace(/^http:\/\//i, 'https://'));
  } catch (e) {
    console.warn('Could not set the modpack icon:', e);
    showToast('Installed, but the modpack icon could not be copied: ' + e, 'warning');
  }
}

// Icon chosen in the Edit Instance dialog, applied on Save:
// undefined = unchanged, null = reset to the loader logo, { libraryId } = an icon from the library.
let pendingEditIcon;
let refreshEditIconLibrary = () => {};

async function applyPendingEditIcon(versionId) {
  const pending = pendingEditIcon;
  pendingEditIcon = undefined;
  if (pending === undefined) return;
  try {
    if (pending === null) await api.setInstanceIcon(versionId, {});
    else await api.setInstanceIcon(versionId, { libraryId: pending.libraryId });
  } catch (e) {
    showToast('Could not change the icon: ' + e, 'error');
  }
}

// The running-instances list comes from the process tracker and only has a
// few fields (no icon), so the full instance record is looked up by id.
function fullInstanceFor(info) {
  if (!info) return info;
  const full = getInstances().find(i => i.version_id === info.version_id);
  return full ? { ...info, ...full } : info;
}

function loaderLabel(loader) {
  const key = (loader || 'vanilla').toLowerCase();
  if (key === 'neoforge') return 'NeoForge';
  if (key === 'vanilla') return 'Vanilla';
  if (key === 'unknown') return 'Vanilla';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function isLikelyMcVersion(v) {
  if (!v || typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  return /^[0-9]+(\.[0-9]+)*(-.+)?$/.test(s) || /^[0-9]{2}w[0-9]{2}[a-z]$/.test(s) || /^[abcr][0-9]/.test(s);
}

// ══════════════════════════════════════════════════════════════════
// FALLBACK / EMPTY-STATE ICONS — plain inline SVG, no emoji anywhere.
// Each one is contextual to where it's used rather than one glyph
// reused everywhere: "?" for an unresolved/unknown item icon, and a
// different simple line icon per kind of "nothing here" state.
// ══════════════════════════════════════════════════════════════════
// A mod/project icon that couldn't be found or failed to load — "this is
// something, we just don't know its picture".
const ICON_UNKNOWN_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/><path d="M9.4 9.4a2.6 2.6 0 1 1 3.6 3.4c-.6.5-1 .9-1 1.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="16.9" r="0.95" fill="currentColor"/></svg>';
// Empty list of items (no mods installed, no instances yet).
const ICON_EMPTY_BOX_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3.5 8.3 12 4l8.5 4.3V16L12 20.3 3.5 16V8.3Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M3.9 8.1 12 12.4l8.1-4.3" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 12.4V20.3" stroke="currentColor" stroke-width="1.6"/></svg>';
const ICON_COPY_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="8.5" y="8.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.7"/><path d="M5.5 15.5h-1a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
const ICON_CHEVRON_LEFT_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M15 5.5 8 12l7 6.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_CHEVRON_RIGHT_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M9 5.5l7 6.5-7 6.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_CLOSE_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
// No search/filter results found.
const ICON_SEARCH_EMPTY_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="10.3" cy="10.3" r="6.3" stroke="currentColor" stroke-width="1.8"/><path d="m19.3 19.3-4.2-4.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
// Read-only / locked content (modpack-managed mods).
const ICON_LOCK_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="5" y="10.5" width="14" height="9" rx="1.6" stroke="currentColor" stroke-width="1.6"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="12" cy="14.8" r="1.3" fill="currentColor"/></svg>';
// A packaged bundle (modpack badge).
const ICON_PACKAGE_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3.5 8.3 12 4l8.5 4.3V16L12 20.3 3.5 16V8.3Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M3.9 8.1 12 12.4l8.1-4.3M12 12.4V20.3" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.7 6.1 16.1 10.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
// Delete / trash.
const ICON_TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 7h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M9.5 7V5.2c0-.66.54-1.2 1.2-1.2h2.6c.66 0 1.2.54 1.2 1.2V7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.5 7 7.3 19a1.6 1.6 0 0 0 1.6 1.5h6.2a1.6 1.6 0 0 0 1.6-1.5L17.5 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M10.2 11v6M13.8 11v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
// Nothing hidden / nothing to show that's "off" by choice.
const ICON_EYE_OFF_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1.5 12C3 9 7 5 12 5s9 4 10.5 7c-1.5 3-5.5 7-10.5 7S3 15 1.5 12Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="12" r="3.1" stroke="currentColor" stroke-width="1.6"/></svg>';
// Something failed to load.
const ICON_WARNING_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 3.5 22 20H2L12 3.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 10v4.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1" fill="currentColor"/></svg>';

// ══════════════════════════════════════════════════════════════════
// CARD CULLING — cheap "lightweight paint" mode for offscreen cards
// ══════════════════════════════════════════════════════════════════
// Long lists (Discover results, the instance list, settings cards) each use
// backdrop-filter blur, shadows, gradients, etc. per card. Repainting all of
// that for cards scrolled out of view is wasted GPU work. Rather than
// unmounting cards (which would drop their event listeners — e.g. the
// Discover download button), an IntersectionObserver just toggles a
// `.is-culled` class that strips the expensive-to-repaint visual effects
// while a card is off-screen, and restores them the moment it scrolls back
function enableCardCulling(container, cardSelector, options = {}) {
  if (!container) return;

  if (container._cullObserver) {
    container._cullObserver.disconnect();
    container._cullObserver = null;
  }

  const root = options.root || null;
  const rootMargin = options.rootMargin || '300px 0px';

  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      const card = entry.target;
      if (entry.isIntersecting) {
        if (card.classList.contains('is-culled')) {
          card.classList.remove('is-culled');
          card.style.minHeight = '';
        }
        if (card._triggerLoad) {
          card._triggerLoad();
        }
      } else {
        if (!card.classList.contains('is-culled')) {
          const h = card.offsetHeight;
          if (h > 40) {
            card.style.minHeight = `${h}px`;
          }
          card.classList.add('is-culled');
        }
      }
    });
  }, {
    root,
    rootMargin,
    threshold: 0,
  });

  container._cullObserver = observer;
  container.dataset.cullingEnabled = '1';

  const cards = container.querySelectorAll(cardSelector);
  cards.forEach(card => observer.observe(card));

  container._cullRefresh = () => {
    const currentCards = container.querySelectorAll(cardSelector);
    currentCards.forEach(card => {
      observer.unobserve(card);
      observer.observe(card);
    });
  };
}

function refreshCardCullingIn(root) {
  if (!root) return;
  if (root.dataset && root.dataset.cullingEnabled === '1' && root._cullRefresh) {
    root._cullRefresh();
  }
  root.querySelectorAll('[data-culling-enabled="1"]').forEach(el => {
    if (el._cullRefresh) el._cullRefresh();
  });
}

// Cleans up whatever a native folder-picker dialog hands back before it's
// used as a directory. On some Linux desktop environments (GTK/KDE via the
// `xdg-desktop-portal` file-chooser backend), `dialog.open()` can return a
// `file://`-prefixed URI instead of a plain filesystem path — and if that
// URI reaches the backend unsanitized it gets baked permanently into every
// future modpack/instance directory built from it. The backend now
// defends against this too (see `sanitize_user_path` in models.rs), but
// stripping it here as well means the folder-path text field the user
// sees is already correct, not a `file://…` string.
function sanitizePickedPath(p) {
  if (typeof p !== 'string') return p;
  let s = p.trim();
  if (s.startsWith('file://')) {
    s = '/' + s.slice('file://'.length).replace(/^\/+/, '');
  } else if (s.startsWith('file:')) {
    s = '/' + s.slice('file:'.length).replace(/^\/+/, '');
  }
  try { s = decodeURIComponent(s); } catch (e) { /* leave as-is if malformed */ }
  return s;
}

const api = {
  playClickSound: () => invoke('play_click_sound'),
  reportActivity: () => invoke('report_activity'),
  getAccounts: () => invoke('list_accounts'),
  addOfflineAccount: (username) => invoke('add_offline_account', { username }),
  removeAccount: (id) => invoke('remove_account', { id }),
  setActiveAccount: (id) => invoke('set_active_account', { id }),
  microsoftDeviceCodeStart: () => invoke('microsoft_device_code_start'),
  microsoftDeviceCodePoll: () => invoke('microsoft_device_code_poll'),
  microsoftDeviceCodeCancel: () => invoke('microsoft_device_code_cancel'),
  refreshMicrosoftAccount: (id) => invoke('refresh_microsoft_account', { id }),
  refreshAllMicrosoftAccounts: () => invoke('refresh_all_microsoft_accounts'),
  elybyLogin: (username, password) => invoke('elyby_login', { username, password }),
  elybyLogout: (accountId) => invoke('elyby_logout', { accountId }),
  elybyOauthStart: () => invoke('elyby_oauth_start'),
  elybyOauthPoll: () => invoke('elyby_oauth_poll'),
  elybyOauthCancel: () => invoke('elyby_oauth_cancel'),
  fetchElybySkin: (username) => invoke('fetch_elyby_skin', { username }),
  cacheAccountSkin: (username, renderUrl) => invoke('cache_account_skin', { username, renderUrl }),
  listCachedSkins: () => invoke('list_cached_skins'),
  listSkins: () => invoke('list_skins'),
  importSkin: (sourcePath, name) => invoke('import_skin', { sourcePath, name }),
  deleteSkin: (pathOrId) => invoke('delete_skin', { pathOrId }),
  cacheSkinTexture: (name, textureUrl) => invoke('cache_skin_texture', { name, textureUrl }),
  uploadSkinToMojang: (skinPath, variant, accountId) => invoke('upload_skin_to_mojang', { skinPath, variant: variant || null, accountId: accountId || null }),
  resetMojangSkin: (accountId) => invoke('reset_mojang_skin', { accountId: accountId || null }),
  getAccountCapes: (accountId) => invoke('get_account_capes', { accountId: accountId || null }),
  equipMojangCape: (capeId, accountId) => invoke('equip_mojang_cape', { capeId: capeId || null, accountId: accountId || null }),
  syncPresets: () => invoke('sync_presets'),
  getSettings: () => invoke('get_settings'),
  updateSettings: (settings) => invoke('save_settings', { settings }),
  resetSettings: () => invoke('reset_settings'),
  reloadLauncher: () => invoke('reload_launcher'),
  readBackgroundImage: (path) => invoke('read_background_image', { path }),
  openLauncherFolder: () => invoke('open_launcher_folder'),
  getStorageUsage: () => invoke('get_storage_usage'),
  openStorageFolder: (id) => invoke('open_storage_folder', { id }),
  clearStorageItem: (id) => invoke('clear_storage_item', { id }),
  openInstanceFolder: (directory) => invoke('open_instance_folder', { directory: directory || null }),
  getLauncherVersion: () => invoke('get_launcher_version'),
  getSystemInfo: () => invoke('get_system_info'),
  checkForUpdate: () => invoke('check_for_update'),
  getAllChangelogs: () => invoke('get_all_changelogs'),
  downloadUpdate: (url, full, deltaOnly) => invoke('download_update', { url, full, deltaOnly }),
  installUpdate: (downloadedPath, version) => invoke('install_update', { downloadedPath, version }),
  stagedUpdate: () => invoke('staged_update'),
  applyStagedUpdate: () => invoke('apply_staged_update'),
  restartIntoUpdate: () => invoke('restart_into_update'),
  openCurrentExeFolder: () => invoke('open_current_exe_folder'),
  getAvailableVersions: () => invoke('get_available_versions'),
  getCachedVersions: () => invoke('get_cached_versions'),
  getLoaderVersions: (loader, minecraftVersion) => invoke('get_loader_versions', { loader, minecraftVersion }),
  installVersion: (minecraftVersion, loader, loaderVersion, directory, name, oldVersionId, downloadId, skipAssets) =>
    invoke('install_minecraft', {
      payload: {
        minecraft_version: minecraftVersion || '',
        loader: (loader || 'vanilla').toLowerCase(),
        loader_version: loaderVersion || 'latest',
        directory: directory || null,
        name: name || null,
        old_version_id: oldVersionId || null,
        download_id: downloadId || null,
        skip_assets: !!skipAssets,
      }
    }),
  launchGame: (versionId, offline, quickPlaySingleplayer, quickPlayMultiplayer, force) =>
    invoke('launch_minecraft', {
      versionId,
      offline: offline ?? null,
      quickPlaySingleplayer: quickPlaySingleplayer || null,
      quickPlayMultiplayer: quickPlayMultiplayer || null,
      force: force ?? null,
    }),
  updateInstance: (versionId, name, loaderVersion, javaPath, minRamMb, maxRamMb, jvmArgs, loader, minecraftVersion, alwaysOffline) =>
    invoke('update_instance', {
      versionId,
      name: name || null,
      loader: loader || null,
      minecraftVersion: minecraftVersion || null,
      loaderVersion: loaderVersion || null,
      javaPath: javaPath !== undefined ? (javaPath || null) : null,
      minRamMb: minRamMb ? Number(minRamMb) : null,
      maxRamMb: maxRamMb ? Number(maxRamMb) : null,
      jvmArgs: jvmArgs !== undefined ? (jvmArgs || null) : null,
      alwaysOffline: alwaysOffline === undefined ? null : !!alwaysOffline,
    }),
  deleteInstalledVersion: (versionId, directory) => invoke('delete_installed_version', { versionId, directory: directory || null }),
  sendTestCrashReport: (webhookUrl) => invoke('send_test_crash_report', { webhookUrl: webhookUrl || null }),
  deleteInstanceData: (directory, minecraftDirectory) => invoke('delete_instance_data', { directory, minecraftDirectory: minecraftDirectory || null }),
  scanMinecraftVersions: (directory) => invoke('scan_minecraft_versions', { directory: directory || null }),
  getInstalledInstances: () => invoke('get_installed_instances'),
  getHiddenInstances: () => invoke('get_hidden_instances'),
  hideInstance: (versionId) => invoke('hide_instance', { versionId }),
  unhideInstance: (versionId) => invoke('unhide_instance', { versionId }),
  getDependentInstances: (versionId) => invoke('get_dependent_instances', { versionId }),
  createInstanceShortcut: (instanceId, shortcutName, accountId, offline, desktop, appMenu) =>
    invoke('create_instance_shortcut', {
      instanceId,
      shortcutName,
      accountId: accountId || null,
      offline: !!offline,
      desktop: !!desktop,
      appMenu: !!appMenu,
    }),
  getCliLaunchArgs: () => invoke('get_cli_launch_args'),
  hideMainWindow: () => invoke('hide_main_window'),
  showMainWindow: () => invoke('show_main_window'),
  deleteInstanceShortcuts: (instanceId) => invoke('delete_instance_shortcuts', { instanceId }),
  listShortcuts: () => invoke('list_shortcuts'),
  deleteShortcut: (id) => invoke('delete_shortcut', { id }),
  updateShortcut: (id, shortcutName, accountId, offline, desktop, appMenu) =>
    invoke('update_shortcut', {
      id,
      shortcutName,
      accountId: accountId || null,
      offline: !!offline,
      desktop: !!desktop,
      appMenu: !!appMenu,
    }),
  listJavaInstallations: () => invoke('list_java_installations'),
  installManagedJava: (major) => invoke('install_managed_java', { major }),
  deleteManagedJava: (major) => invoke('delete_managed_java', { major }),
  getManagedJavaRootPath: () => invoke('get_managed_java_root_path'),
  openManagedJavaDir: () => invoke('open_managed_java_dir'),
  addCustomJavaPath: (path) => invoke('add_custom_java_path', { path }),
  removeCustomJavaPath: (path) => invoke('remove_custom_java_path', { path }),
  onJavaInstallProgress: (cb) => listen('java-install-progress', cb),
  listMods: (gameDir) => invoke('list_mods', { directory: gameDir }),
  countAdvancements: (gameDir) => invoke('count_advancements', { directory: gameDir }),
  loadGlobalStats: () => invoke('load_global_stats'),
  saveGlobalStats: (stats) => invoke('save_global_stats', { stats }),
  // Backend only needs the mod file's path — it flips .jar <-> .jar.disabled
  // based on the current filename, so gameDir/enable aren't sent.
  toggleMod: (gameDir, modId, enable) => invoke('toggle_mod', { path: modId }),
  deleteMod: (gameDir, modId) => invoke('delete_mod', { path: modId }),
  deleteInstanceSubpath: (gameDir, relativePath) => invoke('delete_instance_subpath', { gameDir, relativePath }),
  onGameCrashed: (cb) => listen('game-crashed', cb),
  openModsFolder: (gameDir) => invoke('open_mods_folder', { directory: gameDir }),
  installModFiles: (paths, gameDir) => invoke('install_mod_files', { paths, directory: gameDir }),
  exportModsList: (path, content) => invoke('export_mods_list', { path, content }),
  readModsListFile: (path) => invoke('read_mods_list_file', { path }),
  // Resource packs / shader packs — same shape as the mod equivalents above,
  // just scoped to the "resourcepacks"/"shaderpacks" folder via `kind`.
  listPacks: (gameDir, kind) => invoke('list_packs', { directory: gameDir, kind }),
  openPacksFolder: (gameDir, kind) => invoke('open_packs_folder', { directory: gameDir, kind }),
  installPackFiles: (paths, gameDir, kind) => invoke('install_pack_files', { paths, directory: gameDir, kind }),
  // Toggling/deleting a pack file works exactly like a mod file (rename with
  // a .disabled suffix / remove the file), so these reuse the same commands.
  togglePack: (path) => invoke('toggle_mod', { path }),
  deletePack: (path) => invoke('delete_mod', { path }),
  // Screenshots — plain files, no toggle/metadata, but delete/folder reuse
  // the same generic backend commands as mods/packs.
  listScreenshots: (gameDir) => invoke('list_screenshots', { directory: gameDir }),
  openScreenshotsFolder: (gameDir) => invoke('open_screenshots_folder', { directory: gameDir }),
  readScreenshotImage: (path) => invoke('read_screenshot_image', { path }),
  deleteScreenshot: (path) => invoke('delete_mod', { path }),
  // Worlds — Minecraft saves with level.dat parsing
  listWorlds: (gameDir) => invoke('list_worlds', { directory: gameDir }),
  openWorldsFolder: (gameDir) => invoke('open_worlds_folder', { directory: gameDir }),
  installWorldFiles: (paths, gameDir) => invoke('install_world_files', { paths, directory: gameDir }),
  readWorldIcon: (path) => invoke('read_world_icon', { path }),
  deleteWorld: (path) => invoke('delete_world', { path }),
  // Servers — servers.dat multiplayer list
  listServers: (gameDir) => invoke('list_servers', { directory: gameDir }),
  addServer: (gameDir, name, ip) => invoke('add_server', { directory: gameDir, name, ip }),
  deleteServer: (gameDir, ip) => invoke('delete_server', { directory: gameDir, ip }),
  pingServer: (serverIp) => invoke('ping_server', { serverIp }),
  getLogs: (level, source) => invoke('get_logs', { level, source }),
  clearLogs: () => invoke('clear_logs'),
  openDevtools: () => invoke('open_devtools'),
  updateDiscordPresence: (tab, playingInstance, mcVersion) =>
    invoke('update_discord_presence', { tab, playingInstance, mcVersion }),
  onLog: (cb) => listen('log-entry', cb),
  onDownloadProgress: (cb) => listen('download-progress', cb),
  onLaunchVerifyStatus: (cb) => listen('launch-verify-status', cb),
  previewModpack: (filePath) => invoke('preview_modpack', { filePath }),
  importModpack: (filePath, instanceName, useCustomDirectory, customDirectory, skipAssets) =>
    invoke('import_modpack', {
      payload: {
        file_path: filePath,
        instance_name: instanceName,
        use_custom_directory: !!useCustomDirectory,
        custom_directory: customDirectory || null,
        skip_assets: typeof skipAssets === 'boolean' ? skipAssets : null,
      },
    }),
  getModpackInfo: (directory) => invoke('get_modpack_info', { directory: directory || null }),
  // Per-instance icon. `opts` is { dataUrl } (a PNG data: URL), { preset } (a
  // built-in loader icon name) or empty to clear the icon.
  setInstanceIcon: (versionId, opts) => invoke('set_instance_icon', {
    versionId,
    dataUrl: (opts && opts.dataUrl) || null,
    preset: (opts && opts.preset) || null,
    libraryId: (opts && opts.libraryId) || null,
  }),
  fetchRemoteIcon: (url) => invoke('fetch_remote_icon', { url }),
  onModpackImportProgress: (cb) => listen('modpack-import-progress', cb),
  onGenericDownloadProgress: (cb) => listen('generic-download-progress', cb),
  // Each instance install has its own id, so several can run at once and be
  // paused / resumed / cancelled independently.
  pauseDownload: (id) => invoke('pause_download', { id: id || null }),
  resumeDownload: (id) => invoke('resume_download', { id: id || null }),
  cancelDownload: (id) => invoke('cancel_download', { id: id || null }),
  // Cancels a "generic" download (mod download/update, dependency install,
  // Java runtime download, etc.) by the id its card was given.
  cancelGenericDownload: (downloadId) => invoke('cancel_generic_download', { downloadId }),
  getDefaultMcDir: () => invoke('get_default_minecraft_dir'),
  getRunningInstances: () => invoke('get_running_instances'),
  killInstance: (versionId) => invoke('kill_instance', { versionId }),
  getInstanceConsoleLogs: (versionId) => invoke('get_instance_console_logs', { versionId }),
  checkLinuxZlibConflict: () => invoke('check_linux_zlib_conflict'),
  installLinuxPackage: (packageType) => invoke('install_linux_package', { packageType }),
  discoverSearch: (query, projectType, loader, gameVersion, categories, environment, license, openSourceOnly, page, limit, platform) =>
    invoke('discover_search', {
      query, projectType,
      loader: loader || null,
      gameVersion: gameVersion || null,
      categories: (categories && categories.length) ? categories : null,
      environment: environment || null,
      license: license || null,
      openSourceOnly: !!openSourceOnly,
      page, limit,
      platform: platform || 'modrinth',
    }),
  discoverApiStatus: () => invoke('discover_api_status'),
  discoverGetVersions: (projectId, loader, gameVersion) =>
    invoke('discover_get_versions', { projectId, loader: loader || null, gameVersion: gameVersion || null }),
  discoverGetProject: (projectId) => invoke('discover_get_project', { projectId }),
  discoverGetProjectDetails: (projectId) => invoke('discover_get_project_details', { projectId }),
  discoverDownload: (directory, projectType, fileUrl, fileName, downloadId) =>
    invoke('discover_download', { directory, projectType, fileUrl, fileName, downloadId: downloadId || null }),
  // Modpacks aren't dropped into a folder like a mod/resourcepack — the
  // file is fetched to a scratch path first, then handed to
  // previewModpack/importModpack exactly like a dragged-in .mrpack/.zip.
  discoverDownloadToTemp: (fileUrl, fileName, downloadId) =>
    invoke('discover_download_to_temp', { fileUrl, fileName, downloadId: downloadId || null }),
  discoverGetGameVersions: () => invoke('discover_get_game_versions'),
  discoverGetCategories: (projectType) => invoke('discover_get_categories', { projectType }),
  discoverGetResolutions: (projectType) => invoke('discover_get_resolutions', { projectType }),
  discoverGetPerformanceImpacts: (projectType) => invoke('discover_get_performance_impacts', { projectType }),
  discoverGetFeatures: (projectType) => invoke('discover_get_features', { projectType }),
  discoverGetLicenses: () => invoke('discover_get_licenses'),
  cacheModIcon: (url) => invoke('cache_mod_icon', { url }),
  identifyModsByHash: (hashes) => invoke('identify_mods_by_hash', { hashes }),
  discoverGetProjectsBatch: (ids) => invoke('discover_get_projects_batch', { ids }),
  listPresets: () => invoke('list_presets'),
  getLocalPresets: () => invoke('get_local_presets'),
  syncPresets: () => invoke('sync_presets'),
  onPresetSynced: (cb) => listen('preset-synced', cb),
  onPresetSyncStart: (cb) => listen('preset-sync-start', cb),
  onPresetSyncDone: (cb) => listen('preset-sync-done', cb),
  getPresetIconPath: (presetId) => invoke('get_preset_icon_path', { presetId }),
  resolvePresetModUrl: (modrinthId, loader, mcVersion) =>
    invoke('resolve_preset_mod_url', { modrinthId, loader: loader || null, mcVersion: mcVersion || null }),
  getPresetInstalledMods: (presetId, directory) =>
    invoke('get_preset_installed_mods', { presetId, directory }),
  applyPresetConfig: (presetId, directory) =>
    invoke('apply_preset_config', { presetId, directory }),
  onInstanceLog: (cb) => listen('instance-log', cb),
  onRunningInstancesChanged: (cb) => listen('running-instances-changed', cb),
  onInstancesChanged: (cb) => listen('instances-changed', cb),
  onGameAdvancement: (cb) => listen('game-advancement', cb),
  openInstanceConsoleWindow: async (versionId, name) => {
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    const label = 'console-' + versionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    try {
      const existing = await WebviewWindow.getByLabel(label);
      if (existing) {
        try {
          if (existing.unminimize) await existing.unminimize();
          if (existing.show) await existing.show();
          if (existing.setFocus) await existing.setFocus();
        } catch (focusErr) {
          console.warn('Could not focus existing console window:', focusErr);
        }
        return;
      }
    } catch (checkErr) {
      console.warn('Error checking existing console window:', checkErr);
    }
    const url = 'console.html?instance=' + encodeURIComponent(versionId) + '&name=' + encodeURIComponent(name || versionId);
    new WebviewWindow(label, {
      url,
      title: 'Console — ' + (name || versionId),
      width: 820,
      height: 560,
      minWidth: 480,
      minHeight: 320,
      focus: true,
    });
  },
};

// ── State ──
let settings = null;
let selectedInstanceId = null;

// ── Toast ──
// ── Toast / Notification System (matches Zero-Launcher NotificationPanel) ──
// Toasts with an action button (e.g. "Retry") stay up longer so there's
// actually time to click before it auto-dismisses.
const TOAST_MAX_LIMIT = 10;
// User-configurable (Settings → Appearance → Notifications).
function toastMaxVisible() {
  const n = Math.round(Number(settings && settings.notification_max));
  return Number.isFinite(n) ? Math.min(TOAST_MAX_LIMIT, Math.max(1, n)) : TOAST_MAX_LIMIT;
}
function toastBaseDuration() {
  const sec = Number(settings && settings.notification_duration);
  return (Number.isFinite(sec) ? Math.min(20, Math.max(2, sec)) : 5) * 1000;
}
const toastQueue = [];
let activeToasts = [];

// Tracks whether the launcher window currently has OS focus. Error toasts
// are held back while the window isn't focused (minimized, alt-tabbed
// away, on another desktop/monitor while playing) and released the
// moment focus comes back, rather than popping up — and possibly
// stealing attention or getting dismissed unseen — while nobody's
// actually looking at the launcher. Non-error toasts (success/info/
// warning) aren't held back; those are for things the user just did.
let windowHasFocus = typeof document !== 'undefined' ? document.hasFocus() : true;
if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => {
    windowHasFocus = true;
    drainToastQueue();
  });
  window.addEventListener('blur', () => { windowHasFocus = false; });
}

function drainToastQueue() {
  // Walk the queue in order, but skip over (leave in place) any error
  // toast while the window is unfocused rather than stopping at it — a
  // success/info toast queued behind a held-back error should still show.
  let i = 0;
  while (activeToasts.length < toastMaxVisible() && i < toastQueue.length) {
    const next = toastQueue[i];
    if (next.type === 'error' && !windowHasFocus) {
      i += 1;
      continue;
    }
    toastQueue.splice(i, 1);
    spawnToast(next.message, next.type, next.title, next.actions);
  }
}

function showToast(message, type = 'info', title, actions) {
  if (!title) {
    title = type === 'success' ? 'Success' : type === 'error' ? 'Error' : type === 'warning' ? 'Warning' : 'Info';
  }
  if (type === 'error' && !windowHasFocus) {
    // Held until the window regains focus (see drainToastQueue). Still
    // queued — not dropped — so the user sees it as soon as they're back,
    // it just won't visibly interrupt/pop up while they're away.
    toastQueue.push({ message, type, title, actions });
    return;
  }
  if (activeToasts.length >= toastMaxVisible()) {
    toastQueue.push({ message, type, title, actions });
    return;
  }
  spawnToast(message, type, title, actions);
}

// ── Notification looks ─────────────────────────────────────────────
// Single source of truth for every selectable notification style. `name` is
// what gets stored in settings.notification_style; `cls` is the CSS class;
// `aliases` keep older saved values (incl. the old Rust default
// "Minimal Outline") working.
const NOTIF_DEFAULT_STYLE = 'Minimal';
const NOTIF_STYLES = [
  { name: 'Glass',      cls: 'toast-style-glass',      tag: 'Soft card',      aliases: ['frosted glass'] },
  { name: 'Neon',       cls: 'toast-style-neon',       tag: 'Dark · glowing outline',   aliases: [] },
  { name: 'Solid Card', cls: 'toast-style-solid-card', tag: 'Opaque · top accent',      aliases: ['solid'] },
  { name: 'Pill',       cls: 'toast-style-pill',       tag: 'Rounded capsule',          aliases: [] },
  { name: 'Minimal',    cls: 'toast-style-minimal',    tag: 'Default · thin, understated',      aliases: ['minimal outline'] },
  { name: 'Outline',    cls: 'toast-style-outline',    tag: 'Transparent · bold border', aliases: [] },
  { name: 'Tinted',     cls: 'toast-style-tinted',     tag: 'Filled with type color',   aliases: ['accent fill'] },
  { name: 'Compact',    cls: 'toast-style-compact',    tag: 'Slim · dense',             aliases: [] },
  { name: 'Terminal',   cls: 'toast-style-terminal',   tag: 'Monospace · sharp',        aliases: [] },
  { name: 'Banner',     cls: 'toast-style-banner',     tag: 'Thick top bar',            aliases: [] },
];

// Entrance/exit animations for toasts. `id` is the data-notif-anim value used
// by the CSS, `exit` is how long (ms) the leave transition runs before the
// element is removed. Pure transform/opacity transitions: nothing keeps
// animating once a toast has settled.
const NOTIF_ANIMS = [
  { name: 'Fade',   id: 'fade',   exit: 130, desc: 'Quick fade' },
  { name: 'Slide',  id: 'slide',  exit: 240, desc: 'Glide in from the right' },
  { name: 'Drop',   id: 'drop',   exit: 240, desc: 'Fall from above' },
  { name: 'Pop',    id: 'pop',    exit: 200, desc: 'Scale up with a pop' },
  { name: 'Bounce', id: 'bounce', exit: 260, desc: 'Springy overshoot' },
  { name: 'Flip',   id: 'flip',   exit: 260, desc: '3D flip down' },
  { name: 'None',   id: 'none',   exit: 0,   desc: 'Instant' },
];
const NOTIF_ANIM_DEFAULT = 'Slide';
function normalizeNotifAnimName(raw) {
  const key = String(raw || '').trim().toLowerCase();
  const hit = NOTIF_ANIMS.find(a => a.name.toLowerCase() === key || a.id === key);
  return hit ? hit.name : NOTIF_ANIM_DEFAULT;
}
function currentNotifAnim() {
  const name = normalizeNotifAnimName(settings && settings.notification_animation);
  return NOTIF_ANIMS.find(a => a.name === name) || NOTIF_ANIMS[0];
}
function applyNotifAnim() {
  document.documentElement.dataset.notifAnim = currentNotifAnim().id;
}

function normalizeNotifStyleName(raw) {
  const key = String(raw || '').trim().toLowerCase();
  const hit = NOTIF_STYLES.find(st => st.name.toLowerCase() === key || st.aliases.includes(key));
  return hit ? hit.name : NOTIF_DEFAULT_STYLE;
}

function notifStyleClass(raw) {
  const name = normalizeNotifStyleName(raw);
  return (NOTIF_STYLES.find(st => st.name === name) || NOTIF_STYLES.find(st => st.name === NOTIF_DEFAULT_STYLE)).cls;
}

function spawnToast(message, type, title, actions) {
  const c = document.getElementById('toast-container');
  // Give toasts with an action button extra time so there's a real chance
  // to click it before the auto-dismiss timer fires.
  const baseMs = toastBaseDuration();
  // A crash notice stays for 10 minutes so it can't be missed.
  const duration = title === 'Game Crashed' ? 600000 : (actions && actions.length) ? Math.round(baseMs * 2.4)
    : type === 'error' ? Math.round(baseMs * 1.6) : baseMs;

  const iconMap = { success: '\u2714', error: '\u2715', warning: '\u26A0', info: '\u2139' };
  const icon = iconMap[type] || iconMap.info;

  const styleClass = notifStyleClass(settings && settings.notification_style);

  const t = document.createElement('div');
  t.className = `toast toast-${type} ${styleClass}`;
  const actionsHtml = (actions && actions.length)
    ? `<div class="toast-actions">${actions.map((a, i) => `<button class="toast-action-btn" data-action-index="${i}">${escapeHtml(a.label)}</button>`).join('')}</div>`
    : '';
  // Copy button — only on error toasts, so the exact error text (URLs,
  // status codes, etc.) can be pasted elsewhere without retyping it.
  const copyHtml = type === 'error'
    ? `<button class="toast-copy" title="Copy error details" aria-label="Copy error details">⧉</button>`
    : '';
  t.innerHTML = `
    <span class="toast-icon">${icon}</span>
    <div class="toast-content">
      <div class="toast-title">${title}</div>
      ${message ? `<div class="toast-message">${message}</div>` : ''}
      ${actionsHtml}
    </div>
    <div class="toast-controls">
      <button class="toast-close" aria-label="Dismiss notification">\u2715</button>
      ${copyHtml}
    </div>
  `;
  c.appendChild(t);

  // Enter: flip the opacity class next frame so the browser actually
  // transitions it instead of starting already-visible. One-shot
  // transition, not a running animation — nothing left compositing once
  // it settles.
  requestAnimationFrame(() => t.classList.add('toast-visible'));

  const entry = { el: t, removed: false, timer: null };
  activeToasts.push(entry);

  // Close button
  t.querySelector('.toast-close').addEventListener('click', () => dismissToast(entry));

  // Copy button (error toasts only) — copies title + message as plain text.
  const copyBtn = t.querySelector('.toast-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const text = message ? `${title}: ${message}` : title;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          // Fallback for contexts without the async Clipboard API.
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        copyBtn.classList.add('toast-copy-done');
        copyBtn.textContent = '✓';
        setTimeout(() => {
          copyBtn.classList.remove('toast-copy-done');
          copyBtn.textContent = '⧉';
        }, 1400);
      } catch {
        showToast('Could not copy to clipboard.', 'warning');
      }
    });
  }

  // Action buttons (e.g. the version-list error's "Refresh") — run the
  // caller's handler, then dismiss the toast like a normal interaction.
  if (actions && actions.length) {
    t.querySelectorAll('.toast-action-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const action = actions[Number(btn.dataset.actionIndex)];
        if (action && typeof action.onClick === 'function') action.onClick();
        dismissToast(entry);
      });
    });
  }

  // Auto-dismiss: a single plain JS timer instead of a multi-second CSS
  // animation. No countdown bar to paint/composite for the toast's whole
  // lifetime — this is the main lag fix, since several toasts previously
  // meant several concurrently-animating layers for 5-8s each. Hovering
  // pauses it (clearTimeout) and restarts on leave, same end behavior as
  // before without any per-frame work.
  const startTimer = () => {
    entry.timer = setTimeout(() => dismissToast(entry), duration);
  };
  startTimer();
  t.addEventListener('mouseenter', () => { if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; } });
  t.addEventListener('mouseleave', () => { if (!entry.removed && !entry.timer) startTimer(); });
}

function dismissToast(entry) {
  if (entry.removed) return;
  entry.removed = true;
  if (entry.timer) clearTimeout(entry.timer);
  entry.el.classList.remove('toast-visible');
  setTimeout(() => {
    entry.el.remove();
    activeToasts = activeToasts.filter(e => e !== entry);
    drainToastQueue();
  }, currentNotifAnim().exit);
}
window.showToast = showToast;

// ══════════════════════════════════════════════════════════════════
// TABS
// ══════════════════════════════════════════════════════════════════
// Bumped on every tab switch. Each click captures the token at the time
// it fired; anything that finishes later (a mod list load, a Discover
// search, etc.) checks its captured token against this before touching
// the DOM. That's what stops rapid switching from looking like it "keeps
// going" after you stop — a fast 1→2→3→4 no longer lets tab 1's slow
// network response land on top of tab 4 a second later, it just quietly
// no-ops instead.
let latestTabToken = 0;
let pendingTabSwitchTimer = null;
let lastTabClickAt = 0;
// Per-animation exit time (ms) before the new page is shown. Must match the
// leave durations in main.css ("Selectable tab animations").
const TAB_ANIM_DELAYS = { slide: 200, fade: 120, zoom: 130, rise: 130, swing: 150, swipe: 100, none: 0 };
const TAB_ANIM_NAMES = Object.keys(TAB_ANIM_DELAYS);
// Spam protection: clicks closer together than TAB_SPAM_WINDOW_MS count as
// spamming; the page then only switches after TAB_SPAM_QUIET_MS without clicks.
const TAB_SPAM_WINDOW_MS = 450;
const TAB_SPAM_QUIET_MS = 350;
function getTabAnimation() {
  const v = document.documentElement.dataset.tabAnim;
  return TAB_ANIM_NAMES.includes(v) ? v : 'swipe';
}
// ── Tab animation picker (animated preview cards, like the theme palettes) ──
const TAB_ANIM_OPTIONS = [
  { id: 'swipe', name: 'Swipe',  desc: 'Fast, wide swipe' , badge: 'Default' },
  { id: 'slide', name: 'Slide',  desc: 'Gentle push' },
  { id: 'fade',  name: 'Fade',   desc: 'Soft cross-fade' },
  { id: 'zoom',  name: 'Zoom',   desc: 'Scale in / out' },
  { id: 'rise',  name: 'Rise',   desc: 'Float up' },
  { id: 'swing', name: 'Swing',  desc: '3D tilt' },
  { id: 'none',  name: 'None',   desc: 'Instant' },
];
function renderTabAnimPicker() {
  const grid = document.getElementById('tab-anim-grid');
  const input = document.getElementById('setting-tab-animation');
  if (!grid || !input) return;
  const current = TAB_ANIM_NAMES.includes(input.value) ? input.value : 'swipe';
  grid.innerHTML = '';
  TAB_ANIM_OPTIONS.forEach(opt => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tab-anim-card${opt.id === current ? ' active' : ''}`;
    btn.dataset.anim = opt.id;
    btn.innerHTML = `
      <div class="tab-anim-preview">
        <div class="tap-header">
          <span class="tap-brand">ZERO</span>
          <div class="tap-tabs">
            <span class="tap-ind"></span>
            <span class="tap-lbl tap-lbl-1">Instances</span>
            <span class="tap-lbl tap-lbl-2">Manage</span>
            <span class="tap-lbl">Discover</span>
            <span class="tap-lbl">Presets</span>
          </div>
          <span class="tap-gear"></span>
        </div>
        <div class="tap-content">
          <div class="tab-anim-page tab-anim-page-a">
            <div class="tap-grid"><b></b><b></b><b></b><b></b><b></b><b></b></div>
          </div>
          <div class="tab-anim-page tab-anim-page-b">
            <div class="tap-list"><b></b><b></b><b></b><b></b></div>
          </div>
        </div>
      </div>
      <div class="tab-anim-info">
        <span class="tab-anim-name">${opt.name}</span>
        <span class="tab-anim-desc">${opt.badge || opt.desc}</span>
      </div>`;
    btn.onclick = () => {
      if (input.value === opt.id) return;
      input.value = opt.id;
      document.documentElement.dataset.tabAnim = opt.id;
      grid.querySelectorAll('.tab-anim-card').forEach(c => c.classList.toggle('active', c === btn));
      input.dispatchEvent(new Event('change'));
    };
    grid.appendChild(btn);
  });
}
// ── Background animation picker (live mini previews, pure CSS) ──
const BG_ANIM_OPTIONS = [
  { id: 'Starfield', name: 'Starfield', desc: 'Night sky' },
  { id: 'Waves',     name: 'Waves',     desc: 'Flowing waves' },
  { id: 'Particles', name: 'Particles', desc: 'Floating dots' },
  { id: 'Fireflies', name: 'Fireflies', desc: 'Glowing wander' },
  { id: 'Build Plate', name: 'Build Plate', desc: 'Default' },
  { id: 'Nothing',   name: 'None',      desc: 'No animation' },
];
function _bgaStars(count, size, seed) {
  // Deterministic pseudo-random star field as one box-shadow list (1 element, very cheap).
  let x = seed; const rnd = () => (x = (x * 16807) % 2147483647) / 2147483647;
  const out = [];
  for (let i = 0; i < count; i++) out.push(`${Math.round(rnd() * 190)}px ${Math.round(rnd() * 100)}px 0 ${size > 1 ? 0 : 0}px rgba(255,255,255,${(0.35 + rnd() * 0.55).toFixed(2)})`);
  return out.join(',');
}
function bgAnimPreviewHtml(id) {
  let layers = '';
  if (id === 'Starfield') {
    layers = `<div class="bga-stars bga-stars-far" style="box-shadow:${_bgaStars(22, 1, 7)}"></div>
              <div class="bga-stars bga-stars-near" style="box-shadow:${_bgaStars(9, 2, 31)}"></div>`;
  } else if (id === 'Waves') {
    const wave = (cls) => `<svg class="bga-wave ${cls}" viewBox="0 0 400 100" preserveAspectRatio="none"><path d="M0 30 Q50 0 100 30 T200 30 T300 30 T400 30 V100 H0Z"/></svg>`;
    layers = wave('bga-wave-1') + wave('bga-wave-2') + wave('bga-wave-3');
  } else if (id === 'Particles') {
    const xs = [8, 20, 33, 46, 58, 70, 82, 92, 14, 64];
    layers = xs.map((x, i) => `<i class="bga-dot" style="--x:${x}%;--d:${(i * 0.37).toFixed(2)}s;--t:${(2.6 + (i % 4) * 0.5).toFixed(1)}s;--s:${3 + (i % 3)}px"></i>`).join('');
  } else if (id === 'Fireflies') {
    const pts = [[12, 62], [28, 30], [44, 70], [58, 40], [72, 66], [86, 34], [38, 52]];
    layers = pts.map((p, i) => `<i class="bga-fly" style="--x:${p[0]}%;--y:${p[1]}%;--d:${(i * 0.45).toFixed(2)}s;--t:${(3 + (i % 3) * 0.8).toFixed(1)}s"></i>`).join('');
  } else if (id === 'Build Plate') {
    const px = [10, 22, 34, 47, 59, 71, 83, 92];
    const cells = [[24, 16], [120, 48], [72, 64]];
    layers = '<div class="bga-grid"></div>'
      + cells.map((c, i) => `<i class="bga-cell" style="left:${c[0]}px;top:${c[1]}px;--d:${(i * 1.1).toFixed(1)}s"></i>`).join('')
      + px.map((x, i) => `<i class="bga-px" style="--x:${x}%;--d:${(-i * 0.55).toFixed(2)}s;--t:${(2.8 + (i % 3) * 0.7).toFixed(1)}s;--s:${2 + (i % 3)}px"></i>`).join('');
  } else {
    layers = `<span class="bga-none-label">No animation</span>`;
  }
  return `<div class="bga-scene">${layers}</div>
          <div class="bga-ui"><div class="bga-ui-head"><b></b><span><i></i><i></i><i></i></span></div>
            <div class="bga-ui-tiles"><b></b><b></b><b></b></div></div>`;
}
function renderBgAnimPicker() {
  const grid = document.getElementById('bg-anim-grid');
  const input = document.getElementById('setting-bg-anim-style');
  if (!grid || !input) return;
  const valid = BG_ANIM_OPTIONS.map(o => o.id);
  const current = valid.includes(input.value) ? input.value : 'Build Plate';
  grid.innerHTML = '';
  BG_ANIM_OPTIONS.forEach(opt => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tab-anim-card bga-card${opt.id === current ? ' active' : ''}`;
    btn.dataset.bga = opt.id;
    btn.innerHTML = `
      <div class="tab-anim-preview bga-preview">${bgAnimPreviewHtml(opt.id)}</div>
      <div class="tab-anim-info">
        <span class="tab-anim-name">${opt.name}</span>
        <span class="tab-anim-desc">${opt.desc}</span>
      </div>`;
    btn.onclick = () => {
      if (input.value === opt.id) return;
      input.value = opt.id;
      grid.querySelectorAll('.bga-card').forEach(c => c.classList.toggle('active', c === btn));
      input.dispatchEvent(new Event('change'));
    };
    grid.appendChild(btn);
  });
}

// ── Background style picker (static previews — no running animations) ──
const BG_STYLE_OPTIONS = [
  { id: 'Default',     name: 'Default',     desc: 'Soft top glow',     glows: [[0.18, -0.05, 0.9, 0.18]] },
  { id: 'Midnight',    name: 'Midnight',    desc: 'Deep corner glow',  glows: [[0.82, 1.05, 0.8, 0.21]] },
  { id: 'Sunset',      name: 'Sunset',      desc: 'Two warm glows',    glows: [[0.05, 0.15, 0.7, 0.22], [0.95, 0.85, 0.7, 0.16]] },
  { id: 'Forest',      name: 'Forest',      desc: 'Rising from below', glows: [[0.5, 1.0, 1.1, 0.19]] },
  { id: 'Ocean',       name: 'Ocean',       desc: 'Light from above',  glows: [[0.5, -0.1, 1.3, 0.18]] },
  { id: 'Monochrome',  name: 'Monochrome',  desc: 'No glow',           glows: [] },
  { id: 'Accent Glow', name: 'Accent Glow', desc: 'Strong center',     glows: [[0.5, 0.4, 1.4, 0.32]] },
  { id: 'Nothing',     name: 'Nothing',     desc: 'Flat gray',         glows: [], flat: true },
];
function bgStylePreviewCss(opt) {
  if (opt.flat) return 'background: var(--bg, #0a0a0f);';
  const layers = opt.glows.map(([xr, yr, rr, a]) => {
    const alpha = Math.min(100, Math.round(a * 1.7 * 100));
    return `radial-gradient(circle ${Math.round(rr * 120)}px at ${Math.round(xr * 100)}% ${Math.round(yr * 100)}%, color-mix(in srgb, var(--accent) ${alpha}%, transparent), transparent)`;
  });
  layers.push('linear-gradient(180deg, var(--bg, #0a0a0f), var(--bg-darker, #060609))');
  return `background: ${layers.join(', ')};`;
}
function renderBgStylePicker() {
  const grid = document.getElementById('bg-style-grid');
  const input = document.getElementById('setting-bg-style');
  if (!grid || !input) return;
  const valid = BG_STYLE_OPTIONS.map(o => o.id);
  const current = valid.includes(input.value) ? input.value : 'Default';
  grid.innerHTML = '';
  BG_STYLE_OPTIONS.forEach(opt => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tab-anim-card bgs-card${opt.id === current ? ' active' : ''}`;
    btn.dataset.bgs = opt.id;
    btn.innerHTML = `
      <div class="tab-anim-preview bgs-preview" style="${bgStylePreviewCss(opt)}">
        <div class="bga-ui"><div class="bga-ui-head"><b></b><span><i></i><i></i><i></i></span></div>
          <div class="bga-ui-tiles"><b></b><b></b><b></b></div></div>
      </div>
      <div class="tab-anim-info">
        <span class="tab-anim-name">${opt.name}</span>
        <span class="tab-anim-desc">${opt.desc}</span>
      </div>`;
    btn.onclick = () => {
      if (input.value === opt.id) return;
      input.value = opt.id;
      grid.querySelectorAll('.bgs-card').forEach(c => c.classList.toggle('active', c === btn));
      input.dispatchEvent(new Event('change'));
    };
    grid.appendChild(btn);
  });
}

function getTabSwitchDelay() {
  if (document.documentElement.classList.contains('no-ui-animations')) return 0;
  return TAB_ANIM_DELAYS[getTabAnimation()];
}
// Delay between the tab button changing and the page content actually switching.
const TAB_PAGE_SWITCH_DELAY_MS = 300;

function initTabs() {
  const tabBar = document.getElementById('tab-bar');
  const indicator = document.createElement('div');
  indicator.className = 'tab-indicator';
  if (tabBar) tabBar.prepend(indicator);

  function updateIndicator(btn) {
    if (!btn || !tabBar) return;
    const barRect = tabBar.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const x = btnRect.left - barRect.left;
    const w = btnRect.width;
    if (w > 0) {
      indicator.style.transform = `translate3d(${Math.round(x)}px, 0, 0)`;
      indicator.style.width = `${Math.round(w)}px`;
      if (!indicator.classList.contains('ready')) {
        indicator.classList.add('ready');
      }
    }
  }

  // Position on the initial active tab once rendered
  requestAnimationFrame(() => {
    const active = document.querySelector('.pill-tab.active');
    if (active) updateIndicator(active);
  });

  document.querySelectorAll('.pill-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;

      if (btn.classList.contains('active')) return;

      const myToken = ++latestTabToken;
      const nowTs = performance.now();
      const isSpamming = (nowTs - lastTabClickAt) < TAB_SPAM_WINDOW_MS;
      lastTabClickAt = nowTs;

      document.querySelectorAll('.pill-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      updateIndicator(btn);

      // The tab button + sliding indicator move right away; the page itself
      // switches after a short delay (TAB_PAGE_SWITCH_DELAY_MS) so the
      // button feedback is seen before the content changes. A newer click
      // cancels the pending switch of the previous one.
      if (pendingTabSwitchTimer) clearTimeout(pendingTabSwitchTimer);

      // Direction of travel follows the tab order (moving right → content
      // slides left, and vice versa).
      const tabOrder = Array.from(document.querySelectorAll('.pill-tab')).map(b => b.dataset.tab);
      const visiblePage = document.querySelector('.tab-page.active');
      const fromTab = visiblePage ? visiblePage.id.replace(/^tab-/, '') : null;
      const dirRight = fromTab == null || tabOrder.indexOf(tabId) >= tabOrder.indexOf(fromTab);
      const clearTabAnimClasses = (el) => el && el.classList.remove('tab-leave-l', 'tab-leave-r', 'tab-enter-l', 'tab-enter-r');
      const targetPage = document.getElementById('tab-' + tabId);

      // While the 0.3s wait runs, the current page eases out sideways.
      if (visiblePage && visiblePage !== targetPage) {
        if (getTabSwitchDelay() > 0 && !visiblePage.classList.contains('tab-leave-l') && !visiblePage.classList.contains('tab-leave-r')) {
          visiblePage.classList.add(dirRight ? 'tab-leave-l' : 'tab-leave-r');
        }
      } else if (visiblePage) {
        // Clicked back to the page that's still showing — just undo the exit.
        clearTabAnimClasses(visiblePage);
      }

      pendingTabSwitchTimer = setTimeout(() => {
        pendingTabSwitchTimer = null;
        if (myToken !== latestTabToken) return;
        document.querySelectorAll('.tab-page').forEach(p => {
          clearTabAnimClasses(p);
          p.classList.remove('active');
        });
        const page = targetPage;
        if (page) {
          page.classList.add('active');
          // New page glides in from the direction of travel.
          if (page !== visiblePage) {
            const cls = dirRight ? 'tab-enter-r' : 'tab-enter-l';
            if (getTabAnimation() !== 'none' && !document.documentElement.classList.contains('no-ui-animations')) {
              page.classList.add(cls);
              setTimeout(() => page.classList.remove(cls), 600);
            }
          }
          refreshCardCullingIn(page);
        }
        if (typeof CustomScrollbars !== 'undefined' && CustomScrollbars.updateAll) {
          CustomScrollbars.updateAll();
        }
        // Lazy-load data when switching
        if (tabId === 'instances') {
          if (!skinMiniPreviewInstance) {
            initSkinMiniPreview();
          } else {
            skinMiniPreviewInstance.renderPaused = false;
            resizeSkinMiniPreview();
            updateSkinMiniPreview();
          }
        } else {
          // Pause 3D WebGL render loop when not viewing Instances tab to ensure silky smooth scrolling
          if (skinMiniPreviewInstance) {
            skinMiniPreviewInstance.renderPaused = true;
          }
        }
        if (tabId === 'mods') {
          if (window.refreshContentTypeIndicator) {
            requestAnimationFrame(() => window.refreshContentTypeIndicator(true));
          }
          if (typeof window.updateContentTypeAvailability === 'function') {
            window.updateContentTypeAvailability();
          }
          // Keeps the currently selected content type active when switching back
          if (['mod', 'resourcepack', 'shaderpack', 'screenshot', 'world'].includes(activeContentType)) {
            // If the grid already shows content, refresh it quietly: the
            // signature check skips the rebuild when nothing changed, so
            // coming back to this tab doesn't wipe and redraw every card.
            const warmGrid = !!document.querySelector('#mods-grid .mod-card, #mods-grid .world-card, #mods-grid .screenshot-card');
            if (!warmGrid) showModsTabLoading();
            loadModInstances().then(() => {
              // Bail if the user has already switched to another tab since
              // this chain started — don't render mod data into a tab that
              // isn't (or is no longer) the one being looked at.
              if (myToken !== latestTabToken) return;
              return loadMods({ auto: warmGrid });
            }).catch(() => {}).finally(() => {
              if (myToken !== latestTabToken) return;
              hideModsTabLoading();
            });
          } else {
            setContentType(activeContentType);
          }
        }
        if (tabId === 'discover') {
          initDiscoverTabIfNeeded();
          if (window.refreshDiscoverIndicators) {
            requestAnimationFrame(() => window.refreshDiscoverIndicators());
          }
        }

        if (tabId === 'presets') initPresetsTabIfNeeded();

        // When leaving the Mods tab (which hosts the Screenshots grid), drop the
        // in-memory screenshot data-URL cache and ask the backend to release any
        // heap pages it no longer needs — screenshots are large Base64 blobs that
        // can easily occupy 50–200 MB of JS heap if not actively cleared.
        if (fromTab === 'mods' && tabId !== 'mods') {
          clearScreenshotImageCache();
          disposeShotScroll();
          try { invoke('trim_memory'); } catch (_) {}
        }

        // Update Discord RPC — skip if superseded by a later switch already.
        if (myToken === latestTabToken) {
          const tabName = tabId.charAt(0).toUpperCase() + tabId.slice(1);
          api.updateDiscordPresence(tabName, null, null).catch(() => { });
        }
      }, isSpamming ? Math.max(getTabSwitchDelay(), TAB_SPAM_QUIET_MS) : getTabSwitchDelay());
    });
  });

  // Keep indicator in sync if the window is resized
  if (tabBar && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      const activeBtn = document.querySelector('.pill-tab.active');
      if (activeBtn) updateIndicator(activeBtn);
    }).observe(tabBar);
  }

  // Global Keybinds: Alt + 1..4 for fast Tab Switching, Alt + 5 / Alt + S for Settings Modal
  window.addEventListener('keydown', (e) => {
    // Disable all Alt hotkeys while the setup wizard is active
    if (document.getElementById('tab-setup')?.classList.contains('active')) return;
    // Disable all Alt hotkeys while the create new instance menu is open
    if (document.body.classList.contains('creator-open') || document.body.classList.contains('creator-active')) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const tabMap = {
        '1': 'instances',
        '2': 'mods',
        '3': 'discover',
        '4': 'presets',
      };
      const targetTab = tabMap[e.key];
      if (targetTab) {
        e.preventDefault();
        const tabBtn = document.querySelector(`.pill-tab[data-tab="${targetTab}"]`);
        if (tabBtn) tabBtn.click();
      } else if (e.key === '5' || e.key.toLowerCase() === 's') {
        e.preventDefault();
        const overlay = document.getElementById('settings-modal-overlay');
        if (overlay && !overlay.classList.contains('hidden')) {
          closeSettingsModal();
        } else {
          openSettingsModal();
        }
      }
    }
  });
}

// ══════════════════════════════════════════════════════════════════
// ACCOUNTS SYSTEM & MODAL MANAGER
// ══════════════════════════════════════════════════════════════════

// Privacy → "Hide Username in UI": masks the real username everywhere it's
// displayed (header pill, account switcher modal) without touching the
// actual value used to launch the game or anything sent to the backend.
// Keeps the first character so multiple accounts stay distinguishable.
function maskUsernameForDisplay(name) {
  return name;
}

// Privacy → "Mask Username in Game Directory": replaces the OS username
// with "User" in file paths displayed in the launcher UI when enabled.
function formatDirectoryForDisplay(pathStr) {
  if (!pathStr || typeof pathStr !== 'string') return pathStr || '—';
  if (settings && settings.redact_user_paths === false) {
    return pathStr;
  }
  // Linux / macOS: /home/<username>/... or /Users/<username>/... -> /home/User/... or /Users/User/...
  let formatted = pathStr.replace(/^(\/home\/)[^\/]+(\/|$)/, '$1User$2');
  formatted = formatted.replace(/^(\/Users\/)[^\/]+(\/|$)/, '$1User$2');
  // Windows: C:\Users\<username>\... -> C:\Users\User\...
  formatted = formatted.replace(/^([a-zA-Z]:\\Users\\)[^\\]+(\\|$)/, '$1User$2');
  formatted = formatted.replace(/^([a-zA-Z]:\/Users\/)[^\/]+(\/|$)/, '$1User$2');
  return formatted;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

// Re-renders anything currently showing a username so a live toggle of
// privacy settings takes effect immediately, without waiting for the
// next unrelated refresh.
function applyUsernamePrivacy() {
  refreshAccountUI().catch(() => {});
  if (selectedInstanceId) {
    const inst = getInstances().find(i => i.version_id === selectedInstanceId);
    if (inst) {
      const dirEl = document.getElementById('info-dir');
      if (dirEl) {
        dirEl.textContent = formatDirectoryForDisplay(inst.directory || (settings ? settings.game_directory : '—'));
      }
      const editDirEl = document.getElementById('edit-inst-dir');
      if (editDirEl) {
        editDirEl.textContent = formatDirectoryForDisplay(inst.directory || (settings ? settings.game_directory : '—'));
      }
    }
  }
}

let currentAccountView = 'list';

// Shows one of: the account list + "add account" button (accounts exist),
// or the empty-state choice screen (no accounts yet). Also used to reset
// the modal back to its default view whenever it's (re)opened.
function showAccountView(view) {
  currentAccountView = view;
  const map = {
    list: 'account-list-section',
    empty: 'account-empty-state',
    msa: 'account-msa-section',
    offline: 'account-offline-section',
    elyby: 'account-elyby-section',
  };

  const container = document.getElementById('account-overlay-content');
  const targetId = map[view];
  const targetEl = document.getElementById(targetId);

  // If container is not visible or already closed, just switch classes directly
  const modalOverlay = document.getElementById('account-modal-overlay');
  if (!container || !targetEl || !modalOverlay || modalOverlay.classList.contains('hidden')) {
    Object.values(map).forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.classList.add('hidden');
        el.classList.remove('acc-view-enter', 'acc-view-enter-active');
      }
    });
    if (targetEl) {
      targetEl.classList.remove('hidden');
      targetEl.classList.remove('acc-view-enter', 'acc-view-enter-active');
    }
    if (container) {
      container.style.height = '';
      container.style.overflow = '';
      container.style.transition = '';
    }
    return;
  }

  // 1. Measure current rendered height
  const oldHeight = container.offsetHeight;

  // Prepare target element: make it visible but opacity: 0 and slightly translated
  targetEl.classList.add('acc-view-enter');
  targetEl.classList.remove('acc-view-enter-active');

  // Hide other sections, show target
  Object.values(map).forEach(id => {
    if (id !== targetId) {
      const el = document.getElementById(id);
      if (el) {
        el.classList.add('hidden');
        el.classList.remove('acc-view-enter', 'acc-view-enter-active');
      }
    }
  });
  targetEl.classList.remove('hidden');

  // 2. Measure target height
  container.style.transition = 'none';
  container.style.height = 'auto';
  const newHeight = container.offsetHeight;

  // 3. Lock to oldHeight first, then animate smoothly to newHeight
  container.style.height = oldHeight + 'px';
  container.style.overflow = 'hidden';

  // Force reflow
  container.offsetHeight;

  // Animate the container height like a window resize
  container.style.transition = 'height 0.28s cubic-bezier(0.25, 1, 0.5, 1)';
  container.style.height = newHeight + 'px';

  // Clean up existing transition listeners/timeouts on container
  if (container._resizeTimeout) clearTimeout(container._resizeTimeout);

  // 4. Once resize finishes (or after 280ms), show content with fade/slide
  container._resizeTimeout = setTimeout(() => {
    targetEl.classList.add('acc-view-enter-active');
    // Once transition completes, reset inline styles so contents can expand dynamically if needed
    setTimeout(() => {
      if (currentAccountView === view) {
        container.style.height = '';
        container.style.overflow = '';
        container.style.transition = '';
        targetEl.classList.remove('acc-view-enter', 'acc-view-enter-active');
      }
    }, 240);
  }, 280);
}

// Accounts Manager auto-refresh: while the modal is open, silently
// re-validate every saved Microsoft account's session in the background
// and re-render the list, so an account that expires (or gets fixed by
// signing in on another device) shows up-to-date without the user having
// to manually hit Verify or close/reopen the modal.
let accountManagerAutoRefreshTimer = null;
const ACCOUNT_MANAGER_AUTO_REFRESH_MS = 60_000;

function startAccountManagerAutoRefresh() {
  stopAccountManagerAutoRefresh();
  accountManagerAutoRefreshTimer = setInterval(async () => {
    try {
      await api.refreshAllMicrosoftAccounts();
    } catch (_) {
      // Best-effort — a failed refresh just leaves needs_reauth set on
      // whichever account it was, which the next refreshAccountUI() call
      // will surface normally.
    }
    // Refresh background data without resetting user's current view
    refreshAccountUI(true).catch(() => {});
  }, ACCOUNT_MANAGER_AUTO_REFRESH_MS);
}

function stopAccountManagerAutoRefresh() {
  if (accountManagerAutoRefreshTimer) {
    clearInterval(accountManagerAutoRefreshTimer);
    accountManagerAutoRefreshTimer = null;
  }
}

// Small type-indicator icons for the account list — a Microsoft/Xbox-style
// glyph for online accounts, a "no signal" glyph for offline ones (they
// never touch the network to authenticate).
const ACCOUNT_TYPE_ICON_MICROSOFT = `<svg viewBox="0 0 24 24" width="12" height="12" style="flex-shrink:0;"><rect x="2" y="2" width="9" height="9" fill="#f35325"/><rect x="13" y="2" width="9" height="9" fill="#81bc06"/><rect x="2" y="13" width="9" height="9" fill="#05a6f0"/><rect x="13" y="13" width="9" height="9" fill="#ffba08"/></svg>`;
const ACCOUNT_TYPE_ICON_OFFLINE = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><line x1="1" y1="1" x2="23" y2="23"/><path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"/><path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/><path d="M10.71 5.05A16 16 0 0 1 22.58 9"/><path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>`;
const ACCOUNT_TYPE_ICON_ELYBY = `<svg viewBox="0 0 24 24" width="12" height="12" style="flex-shrink:0;"><rect x="1" y="1" width="22" height="22" rx="4" fill="#06b6d4"/><path d="M7 6.5h10v2.6H10v2.9h6.2v2.5H10v3h7.2V20H7V6.5z" fill="#fff"/></svg>`;

let lastAccountSwitchTimestamp = 0;
let accountSwitchCooldownTimer = null;

let lastActiveAccountId = undefined;

async function refreshAccountUI(isBackgroundRefresh = false) {
  try {
    if (getInstances().length > 0) {
      renderInstanceList();
    }
    updateSkinMiniPreview().catch(() => {});

    const accounts = await api.getAccounts();
    const active = accounts.find(a => a.is_active);
    const currentActiveId = active ? active.id : null;

    if (currentActiveId !== lastActiveAccountId) {
      lastActiveAccountId = currentActiveId;
      // Fetch official capes when the launcher opens or active account changes
      fetchCapesForActiveAccount(true).catch(() => {});
      if (isDressingRoomOpen()) populateDressingRoomSkins();
    }

    const accountNameEl = document.getElementById('account-name');
    if (accountNameEl) {
      accountNameEl.textContent = active
        ? (shouldUseUnknownNametag(active) ? 'Unknown' : maskUsernameForDisplay(active.username))
        : 'No account';
    }

    // If the active Microsoft account's session expired (or something else
    // went wrong signing it back in), flag the header account button so
    // it's obvious at a glance that it needs attention before it'll work.
    const accountBtnEl = document.getElementById('account-btn');
    if (accountBtnEl) {
      const needsReauth = !!(active && active.needs_reauth);
      accountBtnEl.classList.toggle('account-button-needs-reauth', needsReauth);
      accountBtnEl.title = needsReauth
        ? 'Microsoft sign-in expired — click to sign in again'
        : '';
    }

    const headerImg = document.getElementById('account-header-avatar-img');
    const headerFallback = document.getElementById('account-header-fallback');
    if (headerImg && headerFallback) {
      if (active && !shouldUseUnknownProfilePic(active)) {
        setAccountHead(headerImg, active, 32);
        headerImg.classList.remove('hidden');
        headerFallback.style.display = 'none';
        headerImg.onerror = () => {
          headerImg.classList.add('hidden');
          headerFallback.style.display = '';
        };
      } else {
        headerImg.classList.add('hidden');
        headerImg.removeAttribute('src');
        headerFallback.style.display = '';
      }
    }

    const list = document.getElementById('modal-account-list');
    if (!list) return;
    list.innerHTML = '';

    const countEl = document.getElementById('account-list-count');
    if (countEl) countEl.textContent = accounts.length;

    // The choices screen doubles as the empty state; only offer "Back"
    // when there's a profile list to go back to.
    document.getElementById('am-choice-back')?.classList.toggle('hidden', accounts.length === 0);

    if (accounts.length === 0) {
      if (!isBackgroundRefresh || currentAccountView === 'list') {
        showAccountView('empty');
      }
      return;
    }

    // Only force 'list' view if this is NOT a background poll, OR if the user is already on list/empty
    if (!isBackgroundRefresh) {
      showAccountView('list');
    } else if (currentAccountView === 'empty' && accounts.length > 0) {
      showAccountView('list');
    }

    accounts.forEach(acc => {
      const item = document.createElement('div');
      item.className = 'acc-list-item' + (acc.is_active ? ' active' : '');

      const useUnknownTag = shouldUseUnknownNametag(acc);
      const useUnknownPic = shouldUseUnknownProfilePic(acc);
      const initial = (useUnknownTag || useUnknownPic) ? '?' : (acc.username || 'A').charAt(0).toUpperCase();
      const shownName = escapeHtml(useUnknownTag ? 'Unknown' : maskUsernameForDisplay(acc.username));
      const isMsa = acc.account_type === 'microsoft';
      const isElyby = acc.account_type === 'elyby';
      const needsReauth = !!acc.needs_reauth;

      item.classList.toggle('account-item-reauth', needsReauth);
      item.dataset.id = acc.id;
      const TRASH_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6"/></svg>';
      item.innerHTML = `
        <div class="am-item-main">
          <div class="account-avatar">
            <span class="account-avatar-fallback${useUnknownPic ? ' account-avatar-fallback-mc' : ''}">${useUnknownPic ? '?' : initial}</span>
            ${useUnknownPic ? '' : `<img alt="" onerror="this.remove()" onload="this.previousElementSibling.style.display='none'" />`}
          </div>
          <div class="am-item-info">
            <div class="am-item-name">
              <span class="am-item-nick">${shownName}</span>
              ${needsReauth ? '<span class="account-reauth-tag">⚠ Needs Re-auth</span>' : ''}
              ${(!needsReauth && acc.is_active) ? '<span class="am-pill">Active</span>' : ''}
            </div>
            <div class="am-item-meta">
              ${isMsa ? ACCOUNT_TYPE_ICON_MICROSOFT : (isElyby ? ACCOUNT_TYPE_ICON_ELYBY : ACCOUNT_TYPE_ICON_OFFLINE)}
              <span>${isMsa ? 'Microsoft' : (isElyby ? 'Ely.by' : 'Free/Offline')}</span>
            </div>
          </div>
        </div>
        <div class="am-item-actions">
          ${!acc.is_active ? `<button type="button" class="btn-switch-account" data-id="${acc.id}">Use</button>` : ''}
          <button type="button" class="am-icon-btn btn-delete-account" data-id="${acc.id}" title="Remove profile" aria-label="Remove profile">${TRASH_ICON}</button>
        </div>
      `;
      const headImg = item.querySelector('.account-avatar img');
      if (headImg) setAccountHead(headImg, acc);
      list.appendChild(item);
    });

    // Sliding active indicator behind the active account card (same as tab-indicator / content-type-indicator)
    const activeIndicator = document.createElement('div');
    activeIndicator.className = 'acc-list-indicator';
    list.prepend(activeIndicator);

    function updateAccountIndicator(activeCard) {
      if (!activeCard || !list) return;
      // Layout offsets ignore CSS transforms, so the window's zoom-in
      // animation can't shrink the measurement (getBoundingClientRect did).
      const top = activeCard.offsetTop;
      const left = activeCard.offsetLeft;
      const width = activeCard.offsetWidth;
      const height = activeCard.offsetHeight;
      if (width > 0 && height > 0) {
        activeIndicator.style.transform = `translate(${left}px, ${top}px)`;
        activeIndicator.style.width = `${width}px`;
        activeIndicator.style.height = `${height}px`;
        if (!activeIndicator.classList.contains('ready')) {
          activeIndicator.classList.add('ready');
        }
      }
    }

    requestAnimationFrame(() => {
      const activeCard = list.querySelector('.acc-list-item.active');
      if (activeCard) {
        updateAccountIndicator(activeCard);
      }
    });

    // Account selection ONLY on clicking the "Use" button with sliding indicator animation and 1s cooldown
    const now = Date.now();
    const remainingCooldown = Math.max(0, 1000 - (now - lastAccountSwitchTimestamp));

    list.querySelectorAll('.btn-switch-account').forEach(btn => {
      // If still within cooldown, apply cooldown style and disable
      if (remainingCooldown > 0) {
        btn.disabled = true;
        btn.classList.add('cooldown');
      }

      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (Date.now() - lastAccountSwitchTimestamp < 1000) {
          return;
        }

        btn.classList.add('switching');
        btn.textContent = '...';

        const targetCard = btn.closest('.acc-list-item');
        const prevActiveCard = list.querySelector('.acc-list-item.active');

        // Immediately glide the indicator to the clicked card smoothly
        if (targetCard) {
          updateAccountIndicator(targetCard);
        }

        try {
          await api.setActiveAccount(btn.dataset.id);
          lastAccountSwitchTimestamp = Date.now();
          if (prevActiveCard) prevActiveCard.classList.remove('active');
          if (targetCard) targetCard.classList.add('active');
          await refreshAccountUI(true);
          showToast('Switched account successfully', 'success');
        } catch (err) {
          showToast('Failed to switch account: ' + err, 'error');
          btn.classList.remove('switching');
          btn.textContent = 'Use';
          if (prevActiveCard) updateAccountIndicator(prevActiveCard);
        }
      });
    });

    // Schedule re-enabling buttons once cooldown expires
    if (remainingCooldown > 0) {
      if (accountSwitchCooldownTimer) clearTimeout(accountSwitchCooldownTimer);
      accountSwitchCooldownTimer = setTimeout(() => {
        list.querySelectorAll('.btn-switch-account').forEach(btn => {
          btn.disabled = false;
          btn.classList.remove('cooldown');
        });
      }, remainingCooldown);
    }

    list.querySelectorAll('.btn-delete-account').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await api.removeAccount(btn.dataset.id);
          await refreshAccountUI(true);
          showToast('Account removed', 'info');
        } catch (err) {
          showToast('Failed to remove account: ' + err, 'error');
        }
      });
    });

  } catch (e) {
    console.error('Failed to load accounts UI', e);
  }
}

// Reusable Microsoft device-code sign-in flow. Both the Accounts Manager
// modal and the setup wizard's Account step need the exact same
// request-code / poll / cancel behavior, just wired to different DOM
// elements — this factory keeps that logic in one place instead of
// duplicated per caller.
function createDeviceSignInFlow({ methodChoiceEl, devicePanelEl, deviceCodeEl, deviceStatusEl, onSuccess }) {
  let devicePollTimer = null;
  let deviceVerificationUri = '';
  let flowGen = 0;      // bumps on every start/cancel so stale polls bail out
  let autoRestarts = 0; // consecutive automatic new-code requests

  function stopDevicePolling() {
    if (devicePollTimer) {
      clearTimeout(devicePollTimer);
      devicePollTimer = null;
    }
  }

  function setDeviceStatus(text, isError) {
    if (!deviceStatusEl) return;
    deviceStatusEl.innerHTML = isError
      ? escapeHtml(text)
      : `<span class="am-spinner"></span>${escapeHtml(text)}`;
    deviceStatusEl.style.color = isError ? 'var(--danger, #ef4444)' : 'var(--text-muted)';
  }

  async function pollDeviceCode(intervalSeconds, myGen) {
    if (myGen !== flowGen) return; // superseded by cancel / a newer code
    let account = null;
    try {
      account = await api.microsoftDeviceCodePoll();
    } catch (e) {
      if (myGen !== flowGen) return;
      const msg = String(e).toLowerCase();
      // The backend ends the session on any terminal failure (expired,
      // declined, rejected, login-chain failure). Anything else
      // (network blip, timeout) leaves the session alive — keep polling.
      const isFatal =
        msg.includes('expired') ||
        msg.includes('declined') ||
        msg.includes('authorization_declined') ||
        msg.includes('access_denied') ||
        msg.includes('bad_verification_code') ||
        msg.includes('sign-in failed') ||
        msg.includes('unexpected response') ||
        msg.includes('no device sign-in in progress');

      if (!isFatal) {
        console.warn('[MSA device poll] transient error, will retry:', e);
        devicePollTimer = setTimeout(() => pollDeviceCode(intervalSeconds, myGen), intervalSeconds * 1000);
        return;
      }

      stopDevicePolling();
      let friendly = 'Sign-in failed — getting you a new code…';
      if (msg.includes('expired')) friendly = 'The code expired — here is a new one.';
      else if (msg.includes('declined') || msg.includes('access_denied')) friendly = 'Sign-in was cancelled in the browser — here is a new code if you want to try again.';
      else if (msg.includes('bad_verification_code')) friendly = 'Microsoft rejected the code — here is a new one.';
      console.warn('[MSA device poll] fatal error:', e);

      // Automatically request a fresh code (max 3 in a row, so a
      // persistent failure can't loop forever).
      if (autoRestarts < 3) {
        autoRestarts++;
        await start({ auto: true, notice: friendly });
      } else {
        autoRestarts = 0;
        setDeviceStatus('Sign-in keeps failing — ' + String(e).replace(/^Error:\s*/, '') + ' Click "Sign In with Microsoft" to try again.', true);
        showToast('Microsoft sign-in failed — please try again.', 'error');
        if (deviceCodeEl) deviceCodeEl.textContent = '— — — — —';
      }
      return;
    }

    if (myGen !== flowGen) return;
    if (account) {
      stopDevicePolling();
      autoRestarts = 0;
      // A UI error while updating the screen must NOT be mistaken for a
      // failed sign-in (the account is already saved by the backend).
      try {
        await onSuccess(account);
      } catch (e) {
        console.error('[MSA device] sign-in succeeded but UI update failed:', e);
        try { await refreshAccountUI(); } catch (_) {}
      }
      return;
    }
    // Still pending — schedule next poll.
    devicePollTimer = setTimeout(() => pollDeviceCode(intervalSeconds, myGen), intervalSeconds * 1000);
  }

  if (deviceCodeEl && !deviceCodeEl.dataset.copyBound) {
    deviceCodeEl.dataset.copyBound = '1';
    deviceCodeEl.style.cursor = 'pointer';
    deviceCodeEl.title = 'Click to copy code';
    deviceCodeEl.addEventListener('click', async () => {
      const code = (deviceCodeEl.textContent || '').trim();
      if (code && code !== '— — — — —') {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(code);
          } else {
            throw new Error('Clipboard API not available');
          }
          showToast(`Copied code "${code}" to clipboard!`, 'info');
        } catch (_) {
          const ta = document.createElement('textarea');
          ta.value = code;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand('copy');
            showToast(`Copied code "${code}" to clipboard!`, 'info');
          } catch (e) {
            showToast(`Failed to copy code: ${e}`, 'error');
          }
          document.body.removeChild(ta);
        }
      }
    });
  }

  async function start(opts = {}) {
    if (!devicePanelEl) return;
    const myGen = ++flowGen;
    stopDevicePolling();
    if (!opts.auto) autoRestarts = 0;
    if (methodChoiceEl) methodChoiceEl.classList.add('hidden');
    devicePanelEl.classList.remove('hidden');
    if (deviceCodeEl) deviceCodeEl.textContent = '— — — — —';
    setDeviceStatus(opts.notice || 'Requesting a sign-in code from Microsoft…', false);
    try {
      const startRes = await api.microsoftDeviceCodeStart();
      if (myGen !== flowGen) return; // cancelled / replaced while waiting
      deviceVerificationUri = startRes.verification_uri || 'https://microsoft.com/link';
      if (deviceCodeEl) {
        deviceCodeEl.textContent = startRes.user_code;
        deviceCodeEl.title = 'Click to copy code';
      }
      setDeviceStatus((opts.notice ? opts.notice + ' ' : '') + 'Waiting for you to sign in… (this page will update automatically)', false);
      const interval = Math.max(startRes.interval || 5, 3);
      devicePollTimer = setTimeout(() => pollDeviceCode(interval, myGen), interval * 1000);
    } catch (e) {
      if (myGen !== flowGen) return;
      const friendly = 'Could not reach Microsoft — check your internet connection and try again.';
      setDeviceStatus(friendly, true);
      showToast(friendly, 'error');
      console.error('[MSA device start] error:', e);
    }
  }

  function cancel() {
    flowGen++;
    autoRestarts = 0;
    stopDevicePolling();
    api.microsoftDeviceCodeCancel().catch(() => {});
    if (devicePanelEl) devicePanelEl.classList.add('hidden');
    if (methodChoiceEl) methodChoiceEl.classList.remove('hidden');
  }

  function openVerificationLink() {
    const url = deviceVerificationUri || 'https://microsoft.com/link';
    // Use the same Rust command as every other "open in browser" call in this
    // codebase — window.__TAURI__.shell.open is a Tauri v1 API and is not
    // available in Tauri v2, which is why the button sometimes did nothing.
    invoke('open_url_in_browser', { url }).catch((e) => {
      console.error('Failed to open Microsoft sign-in page:', e);
      showToast('Could not open browser — please visit ' + url + ' manually.', 'warning');
    });
  }

  return { start, cancel, openVerificationLink, stopDevicePolling: () => { flowGen++; stopDevicePolling(); } };
}

// Opens the Accounts Manager modal (same as clicking the account button in
// the top bar). Shared so other flows — e.g. the "Microsoft sign-in failed"
// launch prompt — can send the user straight there.
let _accountManagerInitPromise = null;
let _cancelAccountManagerClose = null;

async function openAccountManager() {
  const modalOverlay = document.getElementById('account-modal-overlay');
  if (!modalOverlay) return;
  if (_cancelAccountManagerClose) _cancelAccountManagerClose();
  modalOverlay.classList.remove('closing');
  const card = modalOverlay.querySelector('.account-overlay-card');
  if (card) card.style.setProperty('--am-on-accent', wzOnAccent(currentAccentColor()));
  if (!_accountManagerInitPromise) {
    _accountManagerInitPromise = import('./accountManager.js').then((mod) => {
      _cancelAccountManagerClose = mod.cancelAccountManagerClose;
      mod.initAccountManagerModal({
        invoke,
        api,
        showToast,
        refreshAccountUI,
        showAccountView,
        createDeviceSignInFlow,
        isUsernameInappropriate,
        stopAccountManagerAutoRefresh,
      });
    });
  }
  await _accountManagerInitPromise;
  modalOverlay.classList.remove('hidden');
  refreshAccountUI();
  startAccountManagerAutoRefresh();
}

function initAccountDropdown() {
  const accountBtn = document.getElementById('account-btn');
  const modalOverlay = document.getElementById('account-modal-overlay');
  if (accountBtn && modalOverlay) {
    accountBtn.addEventListener('click', () => openAccountManager());
  }
}

// ══════════════════════════════════════════════════════════════════
// FLOATING DOWNLOAD WIDGET (bottom-left)
// ══════════════════════════════════════════════════════════════════
// Shared "download" glyph (an arrow into a tray) used anywhere an update /
// download action needs an icon instead of the old ⬇️ emoji — the per-mod
// update button, the toolbar "Update All" button, etc.
const DOWNLOAD_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 4v12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M6.5 11.5 12 17l5.5-5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 20h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
// Up-arrow-to-tray / down-arrow-to-tray icons used on the Export/Import Mods
// buttons and overlay titles — same stroke style as DOWNLOAD_ICON_SVG above.
const EXPORT_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 15V3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M7.5 7.5 12 3l4.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const IMPORT_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 3v12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M7.5 10.5 12 15l4.5-4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// ── Download-card type icons ────────────────────────────────────────
// A card's left-hand icon reflects *what* is being downloaded: an actual
// mod/resourcepack/modpack/preset/loader picture when one is known, or
// one of these flat glyphs otherwise. Kept in the same stroke style as
// the rest of the app's line icons (see DOWNLOAD_ICON_SVG above).
const DL_ICON_UPDATE_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M20 12a8 8 0 1 1-2.6-5.9" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 4v5h-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const DL_ICON_WRENCH_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M14.7 6.3a4 4 0 0 0-5.4 4.7L4 16.3V20h3.7l5.3-5.3a4 4 0 0 0 4.7-5.4l-2.8 2.8-2-2 2.8-2.8Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/></svg>';
const DL_ICON_PRESET_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 4.5h9.5L19 8v11.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8.5 10.5h7M8.5 14h7M8.5 17.5h4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const DL_ICON_PACKAGE_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3.5 8.3 12 4l8.5 4.3V16L12 20.3 3.5 16V8.3Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M3.9 8.1 12 12.4l8.1-4.3M12 12.4V20.3" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
// Smart Java Detection uses the real Java coffee-cup mark (brand art, not
// a stroke glyph) so it reads as "this is Java" at a glance.
const DL_ICON_JAVA_SVG = javaIconSvgRaw;
const DL_ICON_GENERIC_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 4v12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M6.5 11.5 12 17l5.5-5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 20h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

// Sets a download card's left icon. `opts.icon` picks the glyph family;
// `opts.iconUrl` (mod/modpack/discover-hit art) takes priority when
// present and falls back to the glyph if the image fails to load.
function setDlCardIcon(iconEl, opts) {
  opts = opts || {};
  iconEl.classList.remove('dl-card-icon-brand');
  if (opts.iconUrl) {
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.loading = 'lazy';
    img.addEventListener('error', () => { setDlCardIcon(iconEl, { icon: opts.icon || 'mod' }); }, { once: true });
    img.src = opts.iconUrl;
    iconEl.innerHTML = '';
    iconEl.appendChild(img);
    return;
  }
  switch (opts.icon) {
    case 'loader':
      iconEl.innerHTML = `<img src="${opts.loaderIconUrl || ''}" alt="" draggable="false" />`;
      return;
    case 'update':
      iconEl.innerHTML = DL_ICON_UPDATE_SVG; return;
    case 'wrench':
      iconEl.innerHTML = DL_ICON_WRENCH_SVG; return;
    case 'preset':
      iconEl.innerHTML = DL_ICON_PRESET_SVG; return;
    case 'java':
      iconEl.classList.add('dl-card-icon-brand');
      iconEl.innerHTML = DL_ICON_JAVA_SVG; return;
    case 'mod':
      iconEl.innerHTML = DL_ICON_PACKAGE_SVG; return;
    default:
      iconEl.innerHTML = DL_ICON_GENERIC_SVG; return;
  }
}

let dlHideTimer = null;

function fmtBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function fmtSpeed(bps) {
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps <= 0) return '—';
  return fmtBytes(bps) + '/s';
}
function fmtEta(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
  if (sec < 1) return '<1s';
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// Generates a fresh unique id for a new download card (mod update,
// dependency install, etc.) — used both as the card's key in the downloads
// menu and, where relevant, as the download_id passed to the backend so
// Cancel actually aborts the in-flight transfer.
let dlIdCounter = 0;
function genDlId(prefix) {
  dlIdCounter++;
  return `${prefix}-${Date.now()}-${dlIdCounter}`;
}

// ══════════════════════════════════════════════════════════════════
// HIDDEN WINDOWS TRAY
// ══════════════════════════════════════════════════════════════════
// Some overlay "windows" (currently: the Modpack Extractor and Apply
// Preset windows) can run a task in the background — extracting a pack,
// downloading mods, etc. Closing the ✕ on one of these while its task is
// still running keeps the task going rather than cancelling it; this tray
// is how you find your way back to that window.
//
// This is driven explicitly by the two windows themselves (via
// window.hwMinimize / window.hwDone) rather than inferred from the overlay
// being hidden — both windows also auto-hide *on their own* the moment
// their task finishes successfully, which looks identical to "user closed
// it while it was running" from the DOM's point of view. Only the code
// that actually knows whether a task is in flight can tell those apart.
function initHiddenWindowsWidget() {
  const widget = document.getElementById('hidden-windows-widget');
  const btn = document.getElementById('hw-widget-btn');
  const panel = document.getElementById('hw-widget-panel');
  const sub = document.getElementById('hw-widget-sub');
  const countBadge = document.getElementById('hw-widget-count');
  const list = document.getElementById('hw-list');
  if (!widget || !btn || !panel || !list) return;

  // id -> { id, title, el }
  const minimized = new Map();

  function render() {
    const items = Array.from(minimized.values());
    widget.classList.toggle('hidden', items.length === 0);
    countBadge.classList.toggle('hidden', items.length === 0);
    countBadge.textContent = String(items.length);
    sub.textContent = items.length ? `${items.length} minimized` : '—';

    list.innerHTML = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'hw-empty';
      empty.textContent = 'No hidden windows';
      list.appendChild(empty);
      return;
    }

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'hw-item';
      row.innerHTML = `
        <span class="hw-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="13" rx="2"/><path d="M3.5 9h17"/></svg>
        </span>
        <span class="hw-item-text">
          <span class="hw-item-title"></span>
          <span class="hw-item-sub">Click to reopen</span>
        </span>
        <button type="button" class="hw-item-dismiss" title="Dismiss">✕</button>
      `;
      row.querySelector('.hw-item-title').textContent = item.title;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.hw-item-dismiss')) return;
        if (item.el) item.el.classList.remove('hidden');
        minimized.delete(item.id);
        panel.classList.add('hidden');
        render();
      });
      row.querySelector('.hw-item-dismiss').addEventListener('click', (e) => {
        e.stopPropagation();
        minimized.delete(item.id);
        render();
      });
      list.appendChild(row);
    }
  }

  btn.addEventListener('click', () => {
    panel.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!widget.contains(e.target)) panel.classList.add('hidden');
  });

  // Called by a window when it's closed while its task is still running.
  window.hwMinimize = function hwMinimize(id, title) {
    const el = document.getElementById(id);
    minimized.set(id, { id, title: title || id, el });
    render();
  };

  // Called by a window's task once it truly finishes (success, failure, or
  // cancellation) — clears the tray entry regardless of whether the window
  // is currently open or hidden, since there's nothing left running to
  // come back to.
  window.hwDone = function hwDone(id) {
    if (!minimized.has(id)) return;
    minimized.delete(id);
    render();
  };

  render();
}

// Exposed by initDownloadWidget() once the floating download widget is
// wired up, so any download/update process elsewhere in the app (mod
// downloads/updates, dependency installs, Java runtime downloads, etc.)
// can show its own card in the downloads menu, each independently
// cancellable, instead of everything fighting over one shared indicator.
// The real instance-install progress (api.onDownloadProgress) gets its own
// permanent card id and is wired up inside initDownloadWidget() itself.
let dlWidgetGeneric = null;

// Every instance install gets its own id (used for its download card and
// sent to the backend), so several instances can download at the same time.
let _installIdCounter = 0;
function newInstallDownloadId() {
  _installIdCounter += 1;
  return `install-${Date.now().toString(36)}-${_installIdCounter}-${Math.random().toString(36).slice(2, 7)}`;
}
// Names / folders of installs currently in flight, so two parallel installs
// can't be pointed at the same instance folder.
const activeInstallKeys = new Set();
// Download ids of installs currently running (drives activeDownloadInProgress).
const activeInstallIds = new Set();

function initDownloadWidget() {
  const widget = document.getElementById('dl-widget');
  const btn = document.getElementById('dl-widget-btn');
  const panel = document.getElementById('dl-widget-panel');
  const backdrop = document.getElementById('dl-widget-backdrop');
  const edgeZone = document.getElementById('dl-edge-zone');
  const edgeHint = document.getElementById('dl-edge-hint');
  const dragGrip = document.querySelector('.dl-panel-drag-grip');
  const closeBtn = document.getElementById('dl-panel-close');
  const emptyState = document.getElementById('dl-cards-empty');
  const fillEl = document.getElementById('dl-widget-fill');
  const title = document.getElementById('dl-widget-title');
  const sub = document.getElementById('dl-widget-sub');
  const countBadge = document.getElementById('dl-widget-count');
  const cardsContainer = document.getElementById('dl-cards');
  const cardTemplate = document.getElementById('dl-card-template');
  if (!widget || !cardTemplate) return;

  // ── Open/close the drawer ────────────────────────────────────────────
  // Always transform-only (translateX) so this stays on the compositor
  // thread — no width/left animation, no backdrop-filter.
  function isPanelOpen() { return panel.classList.contains('dl-panel-open'); }

  function openPanel() {
    if (isPanelOpen()) return;
    panel.classList.remove('hidden');
    backdrop.classList.remove('hidden');
    panel.style.willChange = 'transform';
    // Force layout before adding the "open" class so the browser sees
    // the closed transform first and actually animates the transition,
    // instead of collapsing the display:none→flex and the transform
    // change into a single, un-animated paint.
    void panel.offsetWidth;
    panel.classList.add('dl-panel-open');
    backdrop.classList.add('dl-backdrop-open');
  }
  function closePanel() {
    if (!isPanelOpen() && panel.classList.contains('hidden')) return;
    if (typeof closeFilesWindow === 'function') closeFilesWindow();
    panel.classList.remove('dl-panel-open');
    backdrop.classList.remove('dl-backdrop-open');
    const done = () => {
      panel.classList.add('hidden');
      backdrop.classList.add('hidden');
      panel.style.willChange = 'auto';
    };
    let settled = false;
    const onEnd = (e) => {
      if (e && e.target !== panel) return;
      if (settled) return;
      settled = true;
      panel.removeEventListener('transitionend', onEnd);
      done();
    };
    panel.addEventListener('transitionend', onEnd);
    // Fallback in case the transitionend never fires (e.g. the drawer was
    // already mid-drag with transitions disabled).
    setTimeout(() => { if (!settled) { settled = true; done(); } }, 260);
  }
  function togglePanel() { if (isPanelOpen()) closePanel(); else openPanel(); }

  btn.addEventListener('click', togglePanel);
  if (closeBtn) closeBtn.addEventListener('click', closePanel);
  if (backdrop) backdrop.addEventListener('click', closePanel);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isPanelOpen()) closePanel();
  });

  // ── Swipe/drag gesture ───────────────────────────────────────────────
  // Pointer Events unify mouse + touch + pen into one code path, which
  // keeps this cheap on WebKitGTK (no separate touchstart/mousedown
  // listeners fighting each other). touch-action:none on the edge zone
  // and the grip (set in CSS) means we never need preventDefault() calls
  // during the drag to stop page scroll.
  //
  // Important: a drag only "engages" (and starts touching the panel's
  // classes/transform) once the pointer has actually moved past a small
  // threshold in the expected direction. Without that, a plain click/tap
  // (near-zero movement) would fall through the same end-of-drag logic,
  // get judged as "not far enough to open" and get force-closed a moment
  // later — racing with, and undoing, the click handler's own open. A
  // tap that never engages a drag is left alone entirely, so the normal
  // 'click' listener on the button is the only thing that handles it.
  const DRAG_ENGAGE_THRESHOLD = 8; // px of movement before a pointerdown becomes a real drag
  const DRAG_OPEN_THRESHOLD = 60; // px of rightward drag from the edge to open
  const DRAG_CLOSE_THRESHOLD = 70; // px of leftward drag on the open drawer to close
  const DRAG_FLICK_VELOCITY = 0.5; // px/ms — a fast flick commits even if the distance threshold wasn't reached
  let drag = null; // { pointerId, startX, lastX, opening, width, engaged, target, lastT, velocity }

  // ── Hold-to-discover hint ────────────────────────────────────────────
  // Holding a pointer down near the left edge — without dragging — surfaces
  // a small "Swipe right to open" bubble at the held Y position. This is
  // the main way people find the gesture now that the tab itself only
  // shows up during an active download (see showWidget/hideWidgetIfEmpty).
  const EDGE_HOLD_DELAY = 380; // ms held still before the hint appears
  let edgeHoldTimer = null;
  function showEdgeHint(clientY) {
    if (!edgeHint) return;
    const y = Math.max(36, Math.min(window.innerHeight - 36, clientY));
    edgeHint.style.top = `${y}px`;
    edgeHint.style.willChange = 'opacity, transform';
    edgeHint.classList.add('dl-edge-hint-visible');
  }
  function hideEdgeHint() {
    clearTimeout(edgeHoldTimer);
    if (!edgeHint) return;
    edgeHint.classList.remove('dl-edge-hint-visible');
    edgeHint.style.willChange = 'auto';
  }
  function armEdgeHint(clientY) {
    clearTimeout(edgeHoldTimer);
    edgeHoldTimer = setTimeout(() => showEdgeHint(clientY), EDGE_HOLD_DELAY);
  }

  function panelWidth() {
    return panel.getBoundingClientRect().width || 380;
  }

  function engageDrag() {
    panel.classList.remove('hidden');
    backdrop.classList.remove('hidden');
    panel.classList.add('dl-panel-dragging');
    // The backdrop's opacity transition (used for click-to-close etc.) was
    // never being disabled here, so every pointermove during a drag was
    // fighting a 0.2s CSS transition trying to catch up to the finger —
    // that's what made the whole gesture feel laggy. Same fix as the panel
    // already got below: kill the transition for the duration of the drag.
    backdrop.classList.add('dl-backdrop-dragging');
    panel.style.willChange = 'transform';
    backdrop.style.willChange = 'opacity';
    drag.engaged = true;
    drag.width = panelWidth();
    try { drag.target.setPointerCapture(drag.pointerId); } catch (_) {}
  }

  function onDragStart(opening) {
    return (e) => {
      if (drag) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      drag = { pointerId: e.pointerId, startX: e.clientX, lastX: e.clientX, opening, engaged: false, width: 380, target: e.currentTarget, lastT: e.timeStamp, velocity: 0 };
    };
  }
  function onDragMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const prevX = drag.lastX;
    const prevT = drag.lastT;
    drag.lastX = e.clientX;
    drag.lastT = e.timeStamp;
    // Smoothed px/ms velocity — blended rather than replaced each frame so
    // one jittery event near the end of the gesture can't dominate the
    // flick decision in onDragEnd.
    const dt = drag.lastT - prevT;
    if (dt > 0) {
      const instVelocity = (drag.lastX - prevX) / dt;
      drag.velocity = drag.velocity * 0.7 + instVelocity * 0.3;
    }
    const dx = drag.lastX - drag.startX;
    if (!drag.engaged) {
      const movingRightWay = drag.opening ? dx > DRAG_ENGAGE_THRESHOLD : dx < -DRAG_ENGAGE_THRESHOLD;
      if (!movingRightWay) return;
      engageDrag();
    }
    const base = drag.opening ? -drag.width : 0;
    const raw = base + dx;
    // Rubber-band past the fully-open/fully-closed ends instead of hard
    // clamping, so an over-eager swipe still feels alive at the limit
    // rather than snagging on an invisible wall.
    let translate;
    if (raw > 0) {
      translate = raw < drag.width ? raw * 0.35 : drag.width * 0.35;
    } else if (raw < -drag.width) {
      const over = raw + drag.width;
      translate = -drag.width + Math.max(over * 0.35, -drag.width * 0.12);
    } else {
      translate = raw;
    }
    panel.style.transform = `translate3d(${translate}px,0,0)`;
    const openness = 1 + translate / drag.width;
    backdrop.style.opacity = String(Math.max(0, Math.min(1, openness)));
  }
  function onDragEnd(e) {
    if (!drag || (e && e.pointerId !== drag.pointerId)) return;
    const dx = drag.lastX - drag.startX;
    const velocity = drag.velocity;
    const opening = drag.opening;
    const engaged = drag.engaged;
    drag = null;
    if (!engaged) return; // plain click/tap — the 'click' listener handles it
    panel.classList.remove('dl-panel-dragging');
    backdrop.classList.remove('dl-backdrop-dragging');
    panel.style.transform = '';
    panel.style.willChange = 'auto';
    backdrop.style.opacity = '';
    backdrop.style.willChange = 'auto';
    if (opening) {
      const flickOpen = velocity > DRAG_FLICK_VELOCITY;
      const flickClose = velocity < -DRAG_FLICK_VELOCITY;
      if (flickClose) closePanel();
      else if (dx > DRAG_OPEN_THRESHOLD || flickOpen) openPanel();
      else closePanel();
    } else {
      const flickClose = velocity < -DRAG_FLICK_VELOCITY;
      const flickOpen = velocity > DRAG_FLICK_VELOCITY;
      if (flickOpen) openPanel();
      else if (dx < -DRAG_CLOSE_THRESHOLD || flickClose) closePanel();
      else openPanel();
    }
  }

  if (edgeZone) {
    edgeZone.addEventListener('pointerdown', (e) => {
      if (isPanelOpen()) return;
      onDragStart(true)(e);
      armEdgeHint(e.clientY);
    });
    edgeZone.addEventListener('pointermove', (e) => {
      onDragMove(e);
      // Once it's a real drag, the hint has done its job (or wasn't
      // needed) — don't let it pop up mid-swipe.
      if (drag && drag.engaged) hideEdgeHint();
    });
    edgeZone.addEventListener('pointerup', (e) => {
      const wasEngaged = !!(drag && drag.engaged);
      hideEdgeHint();
      onDragEnd(e);
      // A plain tap in here (never became a rightward drag) — this zone
      // is now wide enough to overlap real content like sidebar buttons,
      // so forward the tap to whatever's actually underneath instead of
      // silently swallowing it.
      if (!wasEngaged) {
        edgeZone.style.pointerEvents = 'none';
        const under = document.elementFromPoint(e.clientX, e.clientY);
        edgeZone.style.pointerEvents = '';
        if (under && under !== edgeZone) under.click();
      }
    });
    edgeZone.addEventListener('pointercancel', (e) => {
      hideEdgeHint();
      onDragEnd(e);
    });
  }
  // The collapsed tab itself can also be dragged straight open, so a
  // click-and-drag from the button works the same as the edge zone.
  btn.addEventListener('pointerdown', (e) => {
    if (isPanelOpen()) return;
    onDragStart(true)(e);
    armEdgeHint(e.clientY);
  });
  btn.addEventListener('pointermove', (e) => {
    onDragMove(e);
    if (drag && drag.engaged) hideEdgeHint();
  });
  btn.addEventListener('pointerup', (e) => { hideEdgeHint(); onDragEnd(e); });
  btn.addEventListener('pointercancel', (e) => { hideEdgeHint(); onDragEnd(e); });

  if (dragGrip) {
    dragGrip.addEventListener('pointerdown', onDragStart(false));
    dragGrip.addEventListener('pointermove', onDragMove);
    dragGrip.addEventListener('pointerup', onDragEnd);
    dragGrip.addEventListener('pointercancel', onDragEnd);
  }
  // Swiping left on the drawer's header (but not the scrollable card
  // list, so it doesn't fight vertical scrolling) also closes it.
  const headingRow = panel.querySelector('.dl-panel-heading-row');
  if (headingRow) {
    headingRow.addEventListener('pointerdown', onDragStart(false));
    headingRow.addEventListener('pointermove', onDragMove);
    headingRow.addEventListener('pointerup', onDragEnd);
    headingRow.addEventListener('pointercancel', onDragEnd);
  }

  function updateEmptyState(hasCards) {
    if (emptyState) emptyState.classList.toggle('hidden', hasCards);
  }

  // ── Files side panel — companion drawer attached flush to the right of
  // the downloads panel, showing live per-file breakdown without dimming. ──
  const filesPanel = document.getElementById('dl-files-panel');
  const filesList = document.getElementById('dl-files-list');
  const filesViewport = document.getElementById('dl-files-viewport');
  const filesTitle = document.getElementById('dl-files-title');
  const filesSubtitle = document.getElementById('dl-files-subtitle');
  const filesSpeed = document.getElementById('dl-files-speed');
  const filesCount = document.getElementById('dl-files-count');

  // Virtualized rendering: with a big modpack, `card.files` can easily hit
  // several hundred entries. Keeping a live DOM row per file (even a
  // reused one) meant every scroll/resize/reflow had hundreds of nodes to
  // lay out, which is what caused the lag — the fix isn't fewer updates,
  // it's fewer DOM nodes. Only the rows actually scrolled into view (plus
  // a small buffer) are ever real elements; everything else just lives in
  // `card.files` as plain data until it scrolls into range.
  const ROW_HEIGHT = 44; // must match .dl-file-row's fixed height in CSS
  const ROW_GAP = 0;
  const ROW_STEP = ROW_HEIGHT + ROW_GAP;
  const OVERSCAN = 8; // extra rows rendered above/below the visible band

  const cards = new Map();
  const {
    openFilesWindow,
    closeFilesWindow,
    refreshFilesWindowIfOpen,
    renderFilesList,
    fileStart,
    fileProgress,
    fileDone,
  } = createDownloadFilesPanel({
    filesPanel,
    filesTitle,
    filesSubtitle,
    filesSpeed,
    filesCount,
    filesList,
    filesViewport,
    closeFilesBtn: document.getElementById('btn-close-dl-files'),
    cards,
    ROW_STEP,
    ROW_GAP,
    OVERSCAN,
  });

  // Pre-populates the Files window with every file this download process
  // will eventually touch, marked "pending" (i.e. not downloaded yet) —
  // fileStart()/fileDone() above then move each one along as it's
  // actually reached, so the still-to-come files stay visible instead of
  // only appearing once their own download begins.
  function seedFiles(id, names) {
    const card = cards.get(id);
    if (!card) return;
    const map = getFileMap(card);
    (names || []).forEach(name => {
      if (!name || map.has(name)) return;
      const fresh = { name, status: 'pending' };
      card.files.push(fresh);
      map.set(name, fresh);
    });
    refreshFilesWindowIfOpen(id);
  }
  // Reconciles a card's Files-window state against the real, current set
  // of actively-downloading files reported by the backend (several files
  // in flight at once, each with its own live byte-level percent when
  // known) — shared by the instance-install listener and the modpack
  // extractor listener below so both read the same "really downloading,
  // several files at once" way instead of one being a fake/simulated
  // simplification of the other.
  function reconcileActiveFiles(id, activeFiles) {
    const card = cards.get(id);
    if (!card) return;
    const list = activeFiles || [];
    const activeNow = new Set(list.map(f => f.name));
    const activeBefore = card.activeFileNames || new Set();
    list.forEach(({ name, percent, downloaded_bytes, downloadedBytes, total_bytes, totalBytes }) => {
      if (!activeBefore.has(name)) fileStart(id, name);
      fileProgress(
        id,
        name,
        percent,
        downloadedBytes ?? downloaded_bytes,
        totalBytes ?? total_bytes
      );
    });
    activeBefore.forEach((name) => {
      if (!activeNow.has(name)) fileDone(id, name, true);
    });
    card.activeFileNames = activeNow;
    refreshFilesWindowIfOpen(id);
  }

  // id -> card state. Each card is one download/install process; several
  // can exist at once (an instance install plus one or more mod updates,
  // for instance), each rendered as its own entry in dl-cards.

  // The edge tab now only exists on screen while something is actually
  // downloading/installing — the drawer itself is still always reachable
  // via the edge-zone swipe (and its hold-hint), so nothing is lost by
  // hiding the idle tab; it's just one less permanently-visible thing.
  function showWidget() {
    clearTimeout(dlHideTimer);
    widget.classList.remove('dl-leaving');
    widget.classList.remove('hidden');
    widget.classList.add('dl-active');
  }

  function hideWidgetIfEmpty() {
    if (cards.size > 0) return;
    clearTimeout(dlHideTimer);
    dlHideTimer = setTimeout(() => {
      widget.classList.remove('dl-active', 'dl-paused', 'dl-generic');
      widget.classList.add('hidden');
      countBadge.classList.add('hidden');
      title.textContent = 'Downloads';
      sub.textContent = 'No active downloads';
      fillEl.style.setProperty('--dl-fill', '0');
      updateEmptyState(false);
    }, 250);
  }

  // Recomputes the collapsed edge tab (fill bar/count) and the drawer's
  // status line from whichever cards are currently active.
  function refreshSummary() {
    const list = Array.from(cards.values());
    updateEmptyState(list.length > 0);
    if (list.length === 0) return;
    countBadge.textContent = String(list.length);
    countBadge.classList.toggle('hidden', list.length <= 1);

    const primary = list.find(c => c.status === 'error') || list.find(c => c.status === 'paused') || list[0];
    title.textContent = primary.titleText;
    sub.textContent = list.length > 1 ? `${primary.subText} (+${list.length - 1} more)` : primary.subText;
    widget.classList.toggle('dl-paused', primary.status === 'paused');

    const determinate = list.filter(c => c.percent !== null && c.status === 'downloading');
    if (determinate.length > 0) {
      const avg = determinate.reduce((s, c) => s + c.percent, 0) / determinate.length;
      fillEl.style.setProperty('--dl-fill', String(avg / 100));
      widget.classList.remove('dl-generic');
    } else {
      widget.classList.add('dl-generic');
    }
  }

  function createCard(id) {
    const frag = cardTemplate.content.cloneNode(true);
    const el = frag.querySelector('.dl-card');
    cardsContainer.appendChild(el);
    const card = {
      id,
      el,
      status: 'downloading', // downloading | paused | completed | cancelled | error
      percent: null,
      titleText: '',
      subText: '',
      cancelled: false,
      onPause: null,
      onCancel: null,
      refs: {
        icon: el.querySelector('.dl-card-icon'),
        title: el.querySelector('.dl-card-title'),
        stage: el.querySelector('.dl-card-stage'),
        pill: el.querySelector('.dl-card-status-pill'),
        bar: el.querySelector('.dl-card-bar'),
        file: el.querySelector('.dl-card-file'),
        percent: el.querySelector('.dl-card-stat-percent'),
        speed: el.querySelector('.dl-card-stat-speed'),
        eta: el.querySelector('.dl-card-stat-eta'),
        downloaded: el.querySelector('.dl-card-stat-downloaded'),
        pauseBtn: el.querySelector('.dl-card-pause'),
        cancelBtn: el.querySelector('.dl-card-cancel'),
        filesBtn: el.querySelector('.dl-card-files'),
      },
      files: [], // [{ name, status: 'downloading'|'completed'|'failed' }] — shown in the Files window
      activeFileNames: new Set(), // names currently in p.active_files, used to diff against the next event
    };
    card.refs.pauseBtn.addEventListener('click', async () => {
      if (!card.onPause) return;
      try {
        await card.onPause();
      } catch (e) {
        showToast('Failed to update download: ' + e, 'error');
      }
    });
    card.refs.cancelBtn.addEventListener('click', () => {
      if (!card.onCancel || card.cancelling) return;
      // Instant kill: tear the card down right now instead of waiting for
      // the backend to confirm cancellation — the person clicked Cancel to
      // stop it *now*, not to watch a "Cancelling…" state resolve. The
      // actual stop signal (and best-effort cleanup of whatever was
      // already written to disk) still happens, just after the UI has
      // already moved on.
      card.cancelling = true;
      card.cancelled = true;
      removeCard(id, 0);
      Promise.resolve(card.onCancel()).catch((e) => {
        showToast('Failed to cancel download: ' + e, 'error');
      });
    });
    card.refs.filesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFilesWindow(card);
    });
    setDlCardIcon(card.refs.icon, {});
    cards.set(id, card);
    showWidget();
    return card;
  }

  function removeCard(id, delay) {
    const card = cards.get(id);
    if (!card) return;
    setTimeout(() => {
      if (!cards.has(id)) return;
      card.el.classList.add('dl-card-leaving');
      setTimeout(() => {
        card.el.remove();
        cards.delete(id);
        if (cards.size === 0) hideWidgetIfEmpty();
        else refreshSummary();
      }, 190);
    }, delay);
  }

  // ── Real instance-install progress (byte-level, pausable, cancellable) ──
  // Called immediately by the frontend the moment an install/reinstall is
  // kicked off, so the widget appears right away instead of waiting for
  // the backend's first byte-level progress event — version resolution,
  // metadata fetches, and the "reuse cached files" copy step can all take
  // a few seconds before any of that happens, and without this the button
  // looked like it was doing nothing during that whole stretch.
  function beginInstanceInstallPlaceholder(id, label, loader) {
    let card = cards.get(id);
    if (!card) {
      card = createCard(id);
      card.onPause = async () => {
        if (card.status === 'paused') await api.resumeDownload(id);
        else await api.pauseDownload(id);
      };
      card.onCancel = async () => { await api.cancelDownload(id); };
    }
    setDlCardIcon(card.refs.icon, { icon: 'loader', loaderIconUrl: loaderIcon(loader) });
    card.status = 'downloading';
    card.percent = null;
    card.files = [];
    card.fileByName = new Map();
    card.activeFileNames = new Set();
    card.el.classList.remove('dl-card-paused', 'dl-card-error', 'dl-card-cancelled');
    card.el.classList.remove('dl-card-no-pause', 'dl-card-no-stats');
    card.el.classList.add('dl-card-indeterminate');
    card.titleText = 'Preparing…';
    card.subText = 'Starting install…';
    card.refs.title.textContent = label ? `Minecraft ${label}` : 'Minecraft';
    card.refs.stage.textContent = 'Preparing…';
    card.refs.file.textContent = '—';
    card.refs.speed.textContent = '—';
    card.refs.eta.textContent = '—';
    card.refs.downloaded.textContent = '—';
    card.refs.pill.textContent = 'Preparing';
    card.refs.pauseBtn.innerHTML = '⏸ Pause';
    refreshSummary();
  }

  // Real byte-level progress for every generic download (mod updates,
  // dependency installs, Fix Mods, preset apply, import mods, plain
  // Discover downloads, and Java runtime downloads) — one shared event
  // from the backend, keyed by the same download id each card already
  // uses, so a single listener here drives percent/speed/downloaded for
  // all of them instead of each feature needing its own progress plumbing.
  api.onGenericDownloadProgress((event) => {
    const p = event.payload || {};
    if (!p.id) return;
    let card = cards.get(p.id);
    if (!card) {
      // Recreate card if the WebView was destroyed (e.g. hidden to tray) while
      // the backend download was still running.
      card = createCard(p.id);
      card.el.classList.add('dl-card-no-pause');
      card.refs.title.textContent = p.file_name || 'Downloading…';
      card.refs.stage.textContent = 'Downloading';
      card.onCancel = async () => { await api.cancelGenericDownload(p.id); };
    }
    const r = card.refs;
    const rawSpeed = (typeof p.speed_bps === 'number' && Number.isFinite(p.speed_bps) && p.speed_bps > 0) ? p.speed_bps : 0;
    card.smoothSpeed = rawSpeed > 0
      ? (card.smoothSpeed > 0 ? card.smoothSpeed * 0.7 + rawSpeed * 0.3 : rawSpeed)
      : 0;
    const displaySpeed = card.smoothSpeed;
    if (p.total_bytes > 0) {
      const pct = Math.max(0, Math.min(100, (p.downloaded_bytes / p.total_bytes) * 100));
      card.el.classList.remove('dl-card-indeterminate');
      card.percent = pct;
      r.bar.style.transform = `scaleX(${pct / 100})`;
      r.percent.textContent = `${Math.round(pct)}%`;
      const remaining = Math.max(0, p.total_bytes - p.downloaded_bytes);
      r.eta.textContent = displaySpeed > 0 ? fmtEta(remaining / displaySpeed) : '—';
      if (p.downloaded_bytes >= p.total_bytes && card.status === 'downloading') {
        card.status = 'completed';
        removeCard(p.id, 1500);
      }
    }
    r.speed.textContent = fmtSpeed(displaySpeed);
    r.downloaded.textContent = p.total_bytes > 0
      ? `${fmtBytes(p.downloaded_bytes)} / ${fmtBytes(p.total_bytes)}`
      : fmtBytes(p.downloaded_bytes);
    if (p.file_name) r.file.textContent = p.file_name;
  });

  api.onDownloadProgress((event) => {
    const p = event.payload;
    const cardId = p.id;
    if (!cardId) return;
    let card = cards.get(cardId);
    if (!card) {
      card = createCard(cardId);
      // Launch-time verification reports through the same event but is
      // cancelled via the generic-download flag and can't be paused.
      const isLaunchVerify = String(cardId).startsWith('launch-verify-');
      if (isLaunchVerify) {
        card.el.classList.add('dl-card-no-pause');
        card.onPause = null;
        card.onCancel = async () => { await api.cancelGenericDownload(cardId); };
      } else {
        card.onPause = async () => {
          if (card.status === 'paused') await api.resumeDownload(cardId);
          else await api.pauseDownload(cardId);
        };
        card.onCancel = async () => { await api.cancelDownload(cardId); };
      }
    }
    const r = card.refs;
    const paused = p.status === 'paused';
    const isFinished = p.status === 'completed' || p.status === 'cancelled' || p.status === 'error';
    if (!isFinished) {
      activeInstallIds.add(cardId);
      lastDownloadActivityTime = Date.now();
    } else {
      activeInstallIds.delete(cardId);
    }
    // Only "idle" once *every* running install has finished.
    activeDownloadInProgress = activeInstallIds.size > 0;
    card.status = paused ? 'paused'
      : p.status === 'completed' ? 'completed'
      : p.status === 'cancelled' ? 'cancelled'
      : p.status === 'error' ? 'error'
      : 'downloading';
    card.el.classList.toggle('dl-card-paused', paused);
    card.el.classList.toggle('dl-card-error', p.status === 'error');
    card.el.classList.toggle('dl-card-cancelled', p.status === 'cancelled');

    const pct = Math.max(0, Math.min(100, p.percent || 0));
    card.percent = pct;
    r.bar.style.transform = `scaleX(${pct / 100})`; // not width — see .dl-card-bar in main.css
    r.percent.textContent = Math.round(pct) + '%';

    // Real concurrent file list from the backend (several files download
    // at once), each with its own real byte-level percent when known —
    // fall back to the single current_file for older payload shapes so
    // this doesn't break if a stale build sends one.
    const activeFiles = (p.active_files && p.active_files.length)
      ? p.active_files
      : (p.current_file ? [{ name: p.current_file, percent: null }] : []);
    const activeList = activeFiles.map(f => f.name);

    card.titleText = paused ? 'Paused' : 'Installing…';
    card.subText = paused
      ? (p.current_file || p.stage || p.label)
      : activeList.length > 1
        ? `Downloading ${activeList.length} files…`
        : (activeList[0] || p.stage || p.label);
    r.title.textContent = `Minecraft ${p.label}`;
    r.stage.textContent = p.stage || '';
    r.file.textContent = activeList.length === 0
      ? '—'
      : activeList.length === 1
        ? activeList[0]
        : `${activeList[0]} +${activeList.length - 1} more`;
    r.speed.textContent = paused ? '—' : fmtSpeed(p.speed_bps);
    r.eta.textContent = paused ? '—' : fmtEta(p.eta_seconds);
    r.downloaded.textContent = fmtBytes(p.downloaded_bytes);
    r.pill.textContent = paused ? 'Paused' : 'Downloading';
    r.pauseBtn.innerHTML = paused ? '▶ Resume' : '⏸ Pause';

    // Reconcile the Files window against the real set of currently-active
    // files: anything newly in active_files starts downloading, anything
    // that dropped out (finished, whether via TaskFinished or TaskSkipped
    // upstream) is marked completed, and anything still in flight has its
    // real byte-level percent updated. Shared with the modpack extractor
    // listener below (see reconcileActiveFiles) so both read this exactly
    // the same way.
    if (p.status === 'downloading') {
      reconcileActiveFiles(cardId, activeFiles);
    } else {
      refreshFilesWindowIfOpen(cardId);
    }

    if (p.status === 'completed') {
      r.pill.textContent = 'Completed';
      card.titleText = 'Installed!';
      card.subText = p.label;
      card.files.forEach(f => { if (f.status === 'downloading') f.status = 'completed'; });
      removeCard(cardId, 1800);
    } else if (p.status === 'cancelled') {
      r.pill.textContent = 'Cancelled';
      card.titleText = 'Cancelled';
      removeCard(cardId, 1500);
    } else if (p.status === 'error') {
      r.pill.textContent = 'Error';
      card.titleText = 'Install failed';
      card.subText = p.message || 'Unknown error';
      card.files.forEach(f => { if (f.status === 'downloading') f.status = 'failed'; });
      removeCard(cardId, 3000);
    }
    refreshSummary();
  });

  // ── Generic downloads (mod downloads/updates, dependency installs, Java
  // runtime downloads, discover-tab downloads, etc.) ─────────────────────
  // Each gets its own id (chosen by the caller) and its own card. Unless
  // told otherwise, cancelling calls api.cancelGenericDownload(id), which
  // matches the id the backend expects for discover_download() calls and
  // Java runtime downloads made with that same id.
  function beginGenericDownload(id, titleText, subText, opts) {
    opts = opts || {};
    let card = cards.get(id);
    if (!card) card = createCard(id);
    setDlCardIcon(card.refs.icon, { icon: opts.icon, iconUrl: opts.iconUrl });
    card.files = [];
    card.fileByName = new Map();
    card.activeFileNames = new Set();
    card.status = 'downloading';
    card.cancelled = false;
    card.percent = opts.determinate ? 0 : null;
    card.el.classList.remove('dl-card-paused', 'dl-card-error', 'dl-card-cancelled');
    card.el.classList.add('dl-card-no-pause');
    // Downloads that report real byte-level stats (speed/eta/downloaded,
    // an active-file name) keep that row visible instead of hiding it —
    // used by the modpack extractor, which now reports these for real,
    // the same as an instance install.
    // Any download that can report byte-level progress shows the stats
    // row by default now (percent/speed/ETA/downloaded) — pass
    // `withStats: false` explicitly to opt a card out (e.g. a purely
    // count-based step with nothing to stream).
    card.el.classList.toggle('dl-card-no-stats', opts.withStats === false);
    card.el.classList.toggle('dl-card-no-cancel', !!opts.noCancel);
    card.el.classList.toggle('dl-card-indeterminate', !opts.determinate);
    if (opts.determinate) card.refs.bar.style.transform = 'scaleX(0)';
    card.titleText = titleText;
    card.subText = subText || '';
    card.refs.title.textContent = titleText;
    card.refs.stage.textContent = subText || '';
    card.refs.file.textContent = '—';
    card.refs.speed.textContent = '—';
    card.refs.eta.textContent = '—';
    card.refs.downloaded.textContent = '—';
    card.refs.pill.textContent = 'Downloading';
    card.onPause = null;
    card.onCancel = opts.noCancel ? null : (opts.onCancel || (async () => {
      card.cancelled = true;
      await api.cancelGenericDownload(id);
    }));
    refreshSummary();
  }

  function updateGenericDownload(id, titleText, subText, percent, stats) {
    const card = cards.get(id);
    if (!card) return;
    if (titleText) { card.titleText = titleText; card.refs.title.textContent = titleText; }
    if (subText !== undefined) { card.subText = subText; card.refs.stage.textContent = subText; }
    if (percent !== undefined && percent !== null) {
      card.el.classList.remove('dl-card-indeterminate');
      const pct = Math.max(0, Math.min(100, percent));
      card.percent = pct;
      card.refs.bar.style.transform = `scaleX(${pct / 100})`;
    }
    if (stats) {
      if (stats.file !== undefined) card.refs.file.textContent = stats.file || '—';
      if (stats.speed !== undefined) card.refs.speed.textContent = stats.speed;
      if (stats.eta !== undefined) card.refs.eta.textContent = stats.eta;
      if (stats.downloaded !== undefined) card.refs.downloaded.textContent = stats.downloaded;
    }
    refreshSummary();
  }

  function endGenericDownload(id, success, finalText) {
    const card = cards.get(id);
    if (!card) return;
    card.status = success ? 'completed' : (card.cancelled ? 'cancelled' : 'error');
    card.el.classList.toggle('dl-card-error', card.status === 'error');
    card.el.classList.toggle('dl-card-cancelled', card.status === 'cancelled');
    card.refs.pill.textContent = success ? 'Completed' : (card.cancelled ? 'Cancelled' : 'Error');
    card.titleText = finalText || (success ? 'Done' : (card.cancelled ? 'Cancelled' : 'Failed'));
    card.refs.title.textContent = card.titleText;
    removeCard(id, success ? 1500 : 2200);
  }

  // Programmatic equivalent of pressing Cancel on a card (used by windows
  // that have their own Cancel button for a running batch).
  async function cancelGenericDownloadById(id) {
    const card = cards.get(id);
    if (card) card.cancelled = true;
    try {
      if (card && card.onCancel) await card.onCancel();
      else await api.cancelGenericDownload(id);
    } catch (e) { console.error('Cancel failed', e); }
  }

  function isGenericDownloadCancelled(id) {
    const card = cards.get(id);
    return !!(card && card.cancelled);
  }

  // Marks the instance-install card as failed and removes it after a
  // delay — used when installVersion() rejects *without* the backend
  // ever having emitted a "download-progress" error event first (e.g. it
  // throws during early version/metadata resolution, before any
  // byte-level progress exists). Without this the card built by
  // beginInstanceInstallPlaceholder() was left stuck on "Preparing…"
  // forever, which is why failed installs could look like nothing was
  // happening at all.
  function failInstanceInstall(id, message) {
    const card = cards.get(id);
    if (!card) return;
    card.status = 'error';
    card.el.classList.remove('dl-card-indeterminate', 'dl-card-paused', 'dl-card-cancelled');
    card.el.classList.add('dl-card-error');
    card.refs.pill.textContent = 'Error';
    card.titleText = 'Install failed';
    card.subText = message || 'Unknown error';
    card.refs.title.textContent = card.titleText;
    card.refs.stage.textContent = card.subText;
    refreshSummary();
    removeCard(id, 3000);
  }

  function setGenericDownloadIcon(id, iconUrl, fallbackIcon) {
    const card = cards.get(id);
    if (!card) return;
    setDlCardIcon(card.refs.icon, { iconUrl, icon: fallbackIcon });
  }

  dlWidgetGeneric = {
    busy: () => Array.from(cards.values()).some((c) => c.status === 'downloading' || c.status === 'paused'),
    begin: beginGenericDownload,
    update: updateGenericDownload,
    end: endGenericDownload,
    isCancelled: isGenericDownloadCancelled,
    cancel: cancelGenericDownloadById,
    beginInstanceInstall: beginInstanceInstallPlaceholder,
    failInstanceInstall,
    setIcon: setGenericDownloadIcon,
    fileStart,
    fileDone,
    seedFiles,
    reconcileActiveFiles,
  };
}

// ══════════════════════════════════════════════════════════════════
// INSTANCES
// ══════════════════════════════════════════════════════════════════
// Instances are tracked and persisted by the Rust backend (in
// <game_directory>/versions/instances.json), NOT inside settings — this
// keeps them from getting lost across restarts and keeps them tied to
// whichever .minecraft folder is actually configured.
let instancesCache = [];
let hiddenInstancesCache = [];

async function refreshInstances() {
  // Two sources, merged:
  //  - get_installed_instances: versions this launcher itself tracks
  //    (has a custom display name, loader_version, install timestamp, etc.)
  //  - scan_minecraft_versions: a live scan of <game_dir>/versions/ on disk,
  //    which also picks up versions that were installed by another launcher,
  //    dropped in manually, or otherwise aren't in our own tracking file.
  // Everything found by either is shown and launchable.
  let tracked = [];
  let scanned = [];
  try {
    tracked = await api.getInstalledInstances();
  } catch (e) {
    console.error('Failed to load tracked instances:', e);
  }
  try {
    scanned = await api.scanMinecraftVersions();
  } catch (e) {
    console.error('Failed to scan .minecraft/versions:', e);
  }
  try {
    hiddenInstancesCache = await api.getHiddenInstances();
  } catch (e) {
    console.error('Failed to load hidden instances:', e);
  }

  const byVersionId = new Map();
  const byVersionIdLower = new Map();
  tracked.forEach(inst => {
    byVersionId.set(inst.version_id, inst);
    if (inst.version_id) byVersionIdLower.set(inst.version_id.toLowerCase(), inst);
    if (inst.name) byVersionIdLower.set(inst.name.toLowerCase(), inst);
  });
  // Every loader instance is built on top of a plain vanilla folder
  // (versions/<minecraft version>) that only exists as its base. Such a
  // folder is plumbing, not an instance, so don't list it — otherwise it
  // pops up as a "hidden vanilla instance" (or even a visible duplicate)
  // after an instance is edited, renamed or reinstalled.
  const loaderBaseVersions = new Set();
  tracked.forEach(inst => {
    const l = (inst.loader || 'vanilla').toLowerCase();
    if (l !== 'vanilla' && l !== 'unknown' && inst.minecraft_version) {
      loaderBaseVersions.add(String(inst.minecraft_version).toLowerCase());
    }
  });
  scanned.forEach(v => {
    const existing = byVersionId.get(v.id) || (v.id ? byVersionIdLower.get(v.id.toLowerCase()) : null);
    if (existing) return; // already have a tracked entry
    const scannedLoader = (v.loader || 'vanilla').toLowerCase();
    if ((scannedLoader === 'vanilla' || scannedLoader === 'unknown') && v.id && loaderBaseVersions.has(v.id.toLowerCase())) {
      return; // base folder of a tracked loader instance — not an instance
    }
    byVersionId.set(v.id, {
      name: v.id,
      version_id: v.id,
      minecraft_version: v.minecraft_version || (isLikelyMcVersion(v.id) ? v.id : 'unknown'),
      loader: (v.loader && v.loader.toLowerCase() !== 'unknown') ? v.loader : 'vanilla',
      loader_version: '',
      directory: (settings && settings.game_directory) || '',
      installed_at: '',
      missing_jar: !v.has_jar,
      total_playtime_seconds: 0,
      playtime_history: {},
      last_played_at: null,
      launch_count: 0,
    });
  });

  instancesCache = Array.from(byVersionId.values());
  if (selectedInstanceId && !instancesCache.some(i => i.version_id === selectedInstanceId || (i.version_id && i.version_id.toLowerCase() === selectedInstanceId.toLowerCase()))) {
    selectedInstanceId = null;
  }
  return instancesCache;
}

function getInstances() {
  return instancesCache;
}

// Instances the user chose to "Hide" (currently only reachable from the
// vanilla-instance delete-dependency warning) stay fully installed and
// available everywhere else in the app — they're just left out of the main
// Instances list so it isn't cluttered with versions the user only kept
// around to satisfy a modded instance's dependency.
// Auto-hidden vanilla instances (see getVisibleInstances) can be shown
// again individually via Settings → Hidden Instances, without needing a
// global toggle. That per-instance choice is remembered here, in the
// launcher's local app storage, so it survives restarts.
const VANILLA_OVERRIDES_KEY = 'zerolauncher_shown_vanilla_overrides';
function getVanillaOverrides() {
  try {
    const raw = localStorage.getItem(VANILLA_OVERRIDES_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}
function addVanillaOverride(versionId) {
  const overrides = getVanillaOverrides();
  if (!overrides.includes(versionId)) {
    overrides.push(versionId);
    try { localStorage.setItem(VANILLA_OVERRIDES_KEY, JSON.stringify(overrides)); } catch (e) { /* ignore */ }
  }
}
function removeVanillaOverride(versionId) {
  const overrides = getVanillaOverrides().filter(id => id !== versionId);
  try { localStorage.setItem(VANILLA_OVERRIDES_KEY, JSON.stringify(overrides)); } catch (e) { /* ignore */ }
}

function getVisibleInstances() {
  const vanillaOverrides = getVanillaOverrides();
  const visible = instancesCache.filter(i => {
    if (hiddenInstancesCache.includes(i.version_id)) return false;
    const isVanilla = (i.loader || 'vanilla').toLowerCase() === 'vanilla';
    // Vanilla versions the user never explicitly installed through this
    // launcher (i.e. only picked up by scanning .minecraft/versions) stay
    // hidden by default so the Instances list isn't cluttered with base
    // game files that only exist to satisfy a modded instance's dependency.
    // A vanilla instance actually installed via + New Instance always shows,
    // and so does one the user chose to unhide from Settings.
    const neverInstalledHere = !i.installed_at;
    if (isVanilla && neverInstalledHere && !vanillaOverrides.includes(i.version_id)) return false;
    return true;
  });

  // Apply the user's manual drag-and-drop ordering. Instances not yet in
  // the saved order (new ones) keep their natural relative order and are
  // appended after the ones the user has explicitly arranged.
  const order = getInstanceOrder();
  if (order.length) {
    const orderIndex = new Map(order.map((id, idx) => [id, idx]));
    visible.sort((a, b) => {
      const ai = orderIndex.has(a.version_id) ? orderIndex.get(a.version_id) : Infinity;
      const bi = orderIndex.has(b.version_id) ? orderIndex.get(b.version_id) : Infinity;
      if (ai === bi) return 0;
      return ai - bi;
    });
  }

  // Pinned/favorited instance always floats to the top of the list,
  // overriding whatever manual order the user has dragged it into.
  const favId = getFavoriteInstance();
  if (favId) {
    const favIdx = visible.findIndex(i => i.version_id === favId);
    if (favIdx > 0) {
      const [fav] = visible.splice(favIdx, 1);
      visible.unshift(fav);
    }
  }
  return visible;
}

// The single "favorited" instance, pinned to the top of the Instances list
// and highlighted with the accent glow. Only one instance can be favorited
// at a time; picking a new one replaces the old one. Persisted locally so
// it survives restarts.
const FAVORITE_INSTANCE_KEY = 'zerolauncher_favorite_instance';
function getFavoriteInstance() {
  try {
    return localStorage.getItem(FAVORITE_INSTANCE_KEY) || null;
  } catch (e) {
    return null;
  }
}
function setFavoriteInstance(versionId) {
  try {
    if (versionId) {
      localStorage.setItem(FAVORITE_INSTANCE_KEY, versionId);
    } else {
      localStorage.removeItem(FAVORITE_INSTANCE_KEY);
    }
  } catch (e) { /* ignore */ }
}

// Picks whichever instance should become selected when there's no longer a
// deliberate choice in place (on startup, or after the previously-selected
// instance gets hidden/deleted out from under it). Always prefers the
// pinned/favorited instance — as long as it's actually visible — falling
// back to the first entry of the visible (non-hidden) list, and finally to
// null if nothing is left to select. Never picks a hidden instance: a
// favorite that's since been hidden is skipped in favor of the first
// visible one, since a hidden instance should never end up selected.
function pickFallbackInstance() {
  const visible = getVisibleInstances();
  if (!visible.length) return null;
  const favId = getFavoriteInstance();
  if (favId) {
    const favInstance = visible.find(i => i.version_id === favId);
    if (favInstance) return favInstance.version_id;
  }
  return visible[0].version_id;
}

// Manual drag-and-drop order for the Instances list. Stored as an array of
// version_ids, most-preferred-position first. The favorited instance always
// gets pulled to the top on render regardless of what's saved here.
const INSTANCE_ORDER_KEY = 'zerolauncher_instance_order';
function getInstanceOrder() {
  try {
    const raw = localStorage.getItem(INSTANCE_ORDER_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}
function setInstanceOrder(order) {
  try { localStorage.setItem(INSTANCE_ORDER_KEY, JSON.stringify(order)); } catch (e) { /* ignore */ }
}
// Persists a new order based on the version_ids currently rendered in the
// DOM (post-drag), so future renders keep respecting it.
function saveInstanceOrderFromDOM() {
  const list = document.getElementById('instance-list');
  if (!list) return;
  const ids = Array.from(list.querySelectorAll('.instance-card'))
    .map(el => el.dataset.versionId)
    .filter(Boolean);
  setInstanceOrder(ids);
}

// ═══════════════════════════════════════════════════════════════════
// 3D Skin Viewer (Powered by skin3d)
// ═══════════════════════════════════════════════════════════════════

let currentSkinAnimName = 'walk';
let currentSkinSpeed = 0.5;
let currentSkinEquipType = 'cape';
let currentSkinCapeKey = 'migrator';
let currentSkinSource = SHOW_SKIN_URL;
let currentSkinFacing = 'left';
let currentSkinAnonSkin = false;
let currentSkinAnonTag = false;
let currentSkinAnonPic = false;
let currentSkinEquippedPath = null;
let currentSkinEquippedId = null;
let currentSkinEquippedName = null;
let currentSkinModelType = 'auto-detect';

function getFacingYaw(facing) {
  switch (facing) {
    case 'right':
      return 0.38;
    case 'camera':
      return 0.0;
    case 'left':
    default:
      return -0.38;
  }
}

const PRESET_SKINS = {
  knight: SHOW_SKIN_URL,
  steve: 'https://textures.minecraft.net/texture/414522e74cc844f44fb11f5997d826a59371f42707235cc1e62f675e38d1e',
  alex: 'https://textures.minecraft.net/texture/6e432c7c72db19463b2cf725ed14ec5e8b610c3ea9c77ad45e2c7104b2a8d',
  ninja: 'https://textures.minecraft.net/texture/2e086f67ca43b171694f479d2bbf8933b4fb3d30b91d2c67fe53c072c448bb',
};

const PRESET_CAPES = {
  none: null,
  // NOTE: these were previously corrupted (each hash was missing several
  // characters, so every single one 404'd against Mojang's texture CDN —
  // this was the real reason Cape/Elytra never showed anything at all,
  // for every account, not just offline ones). Verified 64-char hashes below.
  migrator: 'https://textures.minecraft.net/texture/2340c0e03dd24a11b15a8b33c2a7e9e32abb2051b2481d0ba7defd635ca7a933',
  minecon2011: 'https://textures.minecraft.net/texture/953cac8b779fe41383e675ee2b86071a71658f2180f56fbce8aa315ea70e2ed6',
  minecon2012: 'https://textures.minecraft.net/texture/a2e8d97ec79100e90a75d369d1b3ba81273c4f82bc1b737e934eed4a854be1b6',
  minecon2013: 'https://textures.minecraft.net/texture/153b1a0dfcbae953cdeb6f2c2bf6bf79943239b1372780da44bcbb29273131da',
  minecon2015: 'https://textures.minecraft.net/texture/b0cc08840700447322d953a02b965f1d65a13a603bf64b17c803c21446fe1635',
  minecon2016: 'https://textures.minecraft.net/texture/e7dfea16dc83c97df01a12fabbd1216359c0cd0ea42f9999b6e97c584963e980',
  vanilla: 'https://textures.minecraft.net/texture/f9a76537647989f9a0b6d001e320dac591c359e9e61a31f4ce11c88f207f0ad4',
  cherry: 'https://textures.minecraft.net/texture/afd553b39358a24edfe3b8a9a939fa5fa4faa4d9a9c3d6af8eafb377fa05c2bb',
  '15th': 'https://textures.minecraft.net/texture/cd9d82ab17fd92022dbd4a86cde4c382a7540e117fae7b9a2853658505a80625',
};

function createSkinAnimation(name) {
  let anim = null;
  switch (name) {
    case 'idle':
      anim = new IdleAnimation();
      break;
    case 'walk':
      anim = new WalkingAnimation();
      break;
    case 'run':
      anim = new RunningAnimation();
      break;
    case 'wave':
      anim = new WaveAnimation();
      break;
    case 'crouch':
      anim = new CrouchAnimation();
      break;
    case 'fly':
      anim = new FlyingAnimation();
      break;
    case 'hit':
      anim = new HitAnimation();
      break;
    case 'none':
    default:
      anim = null;
      break;
  }
  if (anim) {
    anim.speed = currentSkinSpeed;
  }
  return anim;
}

async function loadSkinIntoViewer(source, modelType = currentSkinModelType) {
  currentSkinSource = source;
  if (skinMiniPreviewInstance && source) {
    try {
      currentMiniPreviewSkinUrl = source;
      await skinMiniPreviewInstance.loadSkin(source, { model: modelType });
      if (skinMiniPreviewInstance.playerObject) {
        skinMiniPreviewInstance.playerObject.rotation.y = getFacingYaw(currentSkinFacing);
        skinMiniPreviewInstance.playerObject.position.y = -2.2;
      }
    } catch (err) {
      console.warn('Could not sync mini preview skin:', err);
    }
  }
}

async function loadCapeIntoViewer(capeKeyOrUrl) {
  const url = PRESET_CAPES[capeKeyOrUrl] !== undefined ? PRESET_CAPES[capeKeyOrUrl] : capeKeyOrUrl;
  if (skinMiniPreviewInstance) {
    try {
      if (!url) {
        skinMiniPreviewInstance.resetCape();
        skinMiniPreviewInstance.playerObject.backEquipment = null;
      } else {
        await skinMiniPreviewInstance.loadCape(url, { backEquipment: currentSkinEquipType });
      }
    } catch (err) {
      console.warn('Could not sync mini preview cape:', err);
    }
  }
}


function getAccountSkinSettingsKey(acc) {
  if (!acc) return 'zero_skin_acc_global';
  return 'zero_skin_acc_' + (acc.id || acc.username || 'default');
}

function loadSkinSettingsForAccount(acc, globalSettings) {
  const isOffline = !acc || acc.account_type === 'offline' || !acc.mc_uuid;
  const key = getAccountSkinSettingsKey(acc);
  let saved = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) saved = JSON.parse(raw);
  } catch (_) {}

  const g = globalSettings || settings || {};

  currentSkinAnimName = (saved && saved.animation) || g.skin_animation || 'walk';
  currentSkinSpeed = (saved && typeof saved.speed === 'number') ? saved.speed : (typeof g.skin_speed === 'number' ? g.skin_speed : 0.5);
  currentSkinFacing = (saved && saved.facing) || g.skin_facing || 'left';
  currentSkinEquipType = (saved && saved.equip) || g.skin_equip_type || 'cape';

  if (isOffline) {
    // Offline accounts default to Unknown Skin, but can switch to My Skin.
    currentSkinAnonSkin = (saved && typeof saved.anonSkin === 'boolean') ? saved.anonSkin : true;
  } else {
    // Microsoft accounts default to showing their own skin unless specifically set to anonymous
    currentSkinAnonSkin = (saved && typeof saved.anonSkin === 'boolean') ? saved.anonSkin : false;
  }

  currentSkinAnonTag = (saved && typeof saved.anonTag === 'boolean')
    ? saved.anonTag
    : (typeof g.skin_anonymous_nametag === 'boolean' ? g.skin_anonymous_nametag : false);

  // Profile Picture (the small round avatar shown in the header/account
  // list) — same "My X / Unknown X" pattern as Skin: offline accounts
  // default to the black "?" unknown picture, Microsoft accounts default
  // to their real head render, but either can switch either way.
  if (saved && typeof saved.anonPic === 'boolean') {
    currentSkinAnonPic = saved.anonPic;
  } else if (typeof g.skin_anonymous_pic === 'boolean') {
    currentSkinAnonPic = g.skin_anonymous_pic;
  } else {
    currentSkinAnonPic = isOffline;
  }

  currentSkinEquippedPath = (saved && saved.equippedSkinPath) || null;
  currentSkinEquippedId = (saved && saved.equippedSkinId) || null;
  currentSkinEquippedName = (saved && saved.equippedSkinName) || null;
}

/// Whether a given account's profile picture (header/account-list avatar)
/// should show the black "?" unknown placeholder instead of its real head
/// render. Reads the same per-account settings as the skin viewer's
/// Anonymous section, without disturbing the currently-loaded in-modal
/// state (`currentSkinAnonPic`).
function shouldUseUnknownProfilePic(acc) {
  if (!acc) return true;
  const isOffline = acc.account_type === 'offline' || !acc.mc_uuid;
  const key = getAccountSkinSettingsKey(acc);
  let saved = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) saved = JSON.parse(raw);
  } catch (_) {}
  if (saved && typeof saved.anonPic === 'boolean') return saved.anonPic;
  if (settings && typeof settings.skin_anonymous_pic === 'boolean') return settings.skin_anonymous_pic;
  return isOffline;
}

/// Whether a given account's nametag should show "Unknown" instead of its real
/// username in the accounts button and accounts manager modal list.
function shouldUseUnknownNametag(acc) {
  if (!acc) return false;
  const key = getAccountSkinSettingsKey(acc);
  let saved = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) saved = JSON.parse(raw);
  } catch (_) {}
  if (saved && typeof saved.anonTag === 'boolean') return saved.anonTag;
  if (settings && typeof settings.skin_anonymous_nametag === 'boolean') return settings.skin_anonymous_nametag;
  return false;
}

function saveSkinSettingsForAccount(acc, customSettings) {
  if (!acc) return;
  const key = getAccountSkinSettingsKey(acc);
  const data = {
    animation: currentSkinAnimName,
    speed: currentSkinSpeed,
    facing: currentSkinFacing,
    equip: currentSkinEquipType,
    anonSkin: Boolean(currentSkinAnonSkin),
    anonTag: Boolean(currentSkinAnonTag),
    anonPic: Boolean(currentSkinAnonPic),
    equippedSkinPath: currentSkinEquippedPath,
    equippedSkinId: currentSkinEquippedId,
    equippedSkinName: currentSkinEquippedName,
    ...customSettings
  };
  try {
    localStorage.setItem(key, JSON.stringify(data));
    if (acc.username) {
      localStorage.setItem('zero_skin_acc_' + acc.username, JSON.stringify(data));
    }
  } catch (_) {}
}

async function openSkinViewerModal() {
  const overlay = document.getElementById('skin-viewer-overlay');
  if (!overlay) return;
  overlay.classList.remove('hidden');

  // The standee sits fully behind this modal — no point spending GPU time
  // rendering WebGL frames nobody can see while it's covered.
  if (skinMiniPreviewInstance) {
    skinMiniPreviewInstance.renderPaused = true;
  }

  const accounts = await api.getAccounts().catch(() => []);
  const active = accounts.find(a => a.is_active);
  const isOffline = !active || active.account_type === 'offline' || !active.mc_uuid;

  // Load active account's specific skin settings
  loadSkinSettingsForAccount(active);

  // Update active facing buttons
  overlay.querySelectorAll('#skin-facing-group .skin-speed-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.facing === currentSkinFacing);
  });

  // Update active speed buttons
  overlay.querySelectorAll('#skin-speed-group .skin-speed-btn').forEach(btn => {
    btn.classList.toggle('active', parseFloat(btn.dataset.speed) === currentSkinSpeed);
  });

  // Update active animation buttons
  overlay.querySelectorAll('#skin-anim-buttons .skin-anim-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.anim === currentSkinAnimName);
  });

  // Update active equip type buttons (Cape / Elytra / None)
  overlay.querySelectorAll('#skin-equip-group .skin-speed-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.equip === currentSkinEquipType);
  });

  // Update Anonymous Skin buttons — offline accounts default to Unknown
  // Skin, but (like Microsoft accounts) can freely switch to My Skin.
  const anonSkinGroup = overlay.querySelector('#skin-anon-skin-group');
  if (anonSkinGroup) {
    const mySkinBtn = anonSkinGroup.querySelector('[data-anon-skin="false"]');
    const unkSkinBtn = anonSkinGroup.querySelector('[data-anon-skin="true"]');
    if (mySkinBtn) {
      mySkinBtn.disabled = false;
      mySkinBtn.style.opacity = '1';
      mySkinBtn.style.cursor = 'pointer';
      mySkinBtn.removeAttribute('title');
      mySkinBtn.classList.toggle('active', !currentSkinAnonSkin);
    }
    if (unkSkinBtn) {
      unkSkinBtn.classList.toggle('active', !!currentSkinAnonSkin);
    }
  }

  // Update Anonymous Nametag buttons
  const anonTagGroup = overlay.querySelector('#skin-anon-tag-group');
  if (anonTagGroup) {
    anonTagGroup.querySelectorAll('.skin-speed-btn').forEach(btn => {
      const isAnon = btn.dataset.anonTag === 'true';
      btn.classList.toggle('active', isAnon === !!currentSkinAnonTag);
    });
  }

  // Update Anonymous Profile Picture buttons
  const anonPicGroup = overlay.querySelector('#skin-anon-pic-group');
  if (anonPicGroup) {
    anonPicGroup.querySelectorAll('.skin-speed-btn').forEach(btn => {
      const isAnon = btn.dataset.anonPic === 'true';
      btn.classList.toggle('active', isAnon === !!currentSkinAnonPic);
    });
  }
}

/// Lightweight header-avatar update used while the skin viewer's Picture
/// toggle is being dragged around but not yet Applied — updates just the
/// header image/fallback from the in-memory choice, without touching
/// localStorage/settings.json (that only happens on Apply), so it can't
/// accidentally get overwritten back from stale saved data.
async function previewHeaderAvatarUnknownState(anonPic) {
  const headerImg = document.getElementById('account-header-avatar-img');
  const headerFallback = document.getElementById('account-header-fallback');
  if (!headerImg || !headerFallback) return;
  const accounts = await api.getAccounts().catch(() => []);
  const active = accounts.find(a => a.is_active);
  if (active && !anonPic) {
    setAccountHead(headerImg, active, 32);
    headerImg.classList.remove('hidden');
    headerFallback.style.display = 'none';
    headerImg.onerror = () => {
      headerImg.classList.add('hidden');
      headerFallback.style.display = '';
    };
  } else {
    headerImg.classList.add('hidden');
    headerImg.removeAttribute('src');
    headerFallback.style.display = '';
  }
}

function closeSkinViewerModal() {
  const overlay = document.getElementById('skin-viewer-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  if (skinMiniPreviewInstance) {
    skinMiniPreviewInstance.renderPaused = false;
  }
}

// Changed by Refresh Skins, so a file replaced on disk is read again.
let skinFileStamp = 0;
const skinFileUrl = (path) =>
  window.__TAURI__.core.convertFileSrc(path) + (skinFileStamp ? `?v=${skinFileStamp}` : '');

/// Re-reads the skins folder and checks the online skin.
async function refreshSkins(button) {
  if (skinRequestBusy) return;
  button.disabled = true;
  button.classList.add('spinning');
  setSkinStatus('Refreshing…', true);
  try {
    skinFileStamp = Date.now();
    const accounts = await api.getAccounts();
    const active = accounts.find((a) => a.is_active);
    await syncRemoteSkin(active);
    await populateDressingRoomSkins({ refresh: false });
    await tidySkins(active);
    await populateDressingRoomSkins({ refresh: false });
    await updateSkinMiniPreview();
    setSkinStatus('Skins refreshed');
  } catch (err) {
    setSkinStatus('');
    showToast(`Could not refresh skins: ${err}`, 'error');
  } finally {
    button.disabled = false;
    button.classList.remove('spinning');
  }
}

/// Removes duplicate pictures, keeping the equipped file where possible.
async function tidySkins(active) {
  const result = await dedupeSkins(api, skinFileUrl, currentSkinEquippedPath ? [currentSkinEquippedPath] : []);
  const kept = result.survivorOf.get(currentSkinEquippedPath);
  if (kept) {
    currentSkinEquippedPath = kept.path;
    currentSkinEquippedId = kept.id;
    currentSkinEquippedName = kept.name;
    saveSkinSettingsForAccount(active);
  }
  return result;
}

/// Saves the account's current online skin. Returns true if it was changed
/// since last time (for example outside the launcher), and equips it here.
async function syncRemoteSkin(active) {
  if (!active || active.account_type !== 'microsoft' || !active.mc_uuid) return false;
  try {
    const cached = await api.cacheSkinTexture(active.username, `https://mineskin.eu/skin/${encodeURIComponent(active.username)}`);
    const { survivorOf, keyOf } = await tidySkins(active);
    const skin = survivorOf.get(cached.path) || cached;
    const key = keyOf.get(skin.path);
    if (!key) return false;
    const storageKey = `zero_skin_remote_${active.id}`;
    const previous = localStorage.getItem(storageKey);
    localStorage.setItem(storageKey, key);
    if (!previous || previous === key || currentSkinEquippedPath === skin.path) return false;
    currentSkinEquippedPath = skin.path;
    currentSkinEquippedId = skin.id;
    currentSkinEquippedName = skin.name;
    saveSkinSettingsForAccount(active);
    return true;
  } catch (err) {
    console.warn('Could not sync the online skin:', err);
    return false;
  }
}

// Skin changes show a small status line, like capes do.
let skinRequestBusy = false;
function setSkinStatus(text, busy = false) {
  skinRequestBusy = busy;
  const el = document.getElementById('dressing-skin-status');
  if (el) el.textContent = text;
}

/// Makes the Slim arms button match the equipped skin.
async function syncSlimToggle() {
  const btn = document.getElementById('btn-dressing-slim');
  if (!btn) return;
  const card = document.querySelector('#dressing-room-skins-grid .dressing-room-skin-card.equipped');
  btn.disabled = !card;
  const model = card
    ? await resolveSkinModel(card.dataset.skinId, skinFileUrl(card.dataset.skinPath)).catch(() => 'classic')
    : 'classic';
  btn.classList.toggle('active', model === 'slim');
  btn.setAttribute('aria-pressed', String(model === 'slim'));
}

async function toggleSlimArms() {
  const card = document.querySelector('#dressing-room-skins-grid .dressing-room-skin-card.equipped');
  if (!card || skinRequestBusy) return;
  const { skinId, skinPath } = card.dataset;
  setSkinStatus('Changing arms…', true);
  try {
    const url = skinFileUrl(skinPath);
    const model = (await resolveSkinModel(skinId, url)) === 'slim' ? 'classic' : 'slim';
    const accounts = await api.getAccounts();
    const active = accounts.find(a => a.is_active);
    if (active && active.account_type === 'microsoft' && active.mc_uuid) {
      await api.uploadSkinToMojang(skinPath, model, active.id);
    }
    setSkinModel(skinId, model);
    await skinMiniPreviewInstance?.loadSkin(url, { model });
    setSkinStatus('');
    renderSkinSnapshot(card.querySelector('.dressing-room-card-canvas'), { skinUrl: url, model }).catch(() => {});
  } catch (err) {
    setSkinStatus('');
    showToast(`Could not change the arms: ${err}`, 'error');
  }
  syncSlimToggle();
}

/// Dressing Room — Wardrobe for browsing, adding, and equipping skins and capes.
// ── Account heads ──────────────────────────────────────────────────
// mc-heads only knows Mojang profiles, so Ely.by heads are cut from the
// account's own Ely.by skin.
const elybyHeadCache = new Map(); // username -> Promise<data URL>
const elybyHeadUrls = new Map(); // last head drawn, to repaint without a blank frame
const elybySkinCache = new Map(); // username -> Promise<{ data_url, model }>
let skinPreviewRun = 0; // only the newest preview update may draw

// Cached so switching accounts is instant. `fresh` asks Ely.by again.
function loadElybySkin(username, { fresh = false } = {}) {
  if (fresh || !elybySkinCache.has(username)) {
    elybyHeadCache.delete(username);
    const request = api.fetchElybySkin(username);
    request.catch(() => {
      if (elybySkinCache.get(username) === request) elybySkinCache.delete(username);
    });
    elybySkinCache.set(username, request);
  }
  return elybySkinCache.get(username);
}

function elybyHeadUrl(username) {
  if (!elybyHeadCache.has(username)) {
    const head = loadElybySkin(username).then((skin) => new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        const unit = image.width / 64;
        for (const x of [8, 40]) { // face, then hat layer
          ctx.drawImage(image, x * unit, 8 * unit, 8 * unit, 8 * unit, 0, 0, 64, 64);
        }
        resolve(canvas.toDataURL());
      };
      image.onerror = () => reject(new Error('Unreadable skin'));
      image.src = skin.data_url;
    }));
    head.catch(() => elybyHeadCache.delete(username));
    elybyHeadCache.set(username, head);
  }
  return elybyHeadCache.get(username);
}

function setAccountHead(img, account, size = 64) {
  img.dataset.headFor = account.id;
  if (account.account_type !== 'elyby') {
    img.src = `https://mc-heads.net/avatar/${encodeURIComponent(account.mc_uuid || account.username || 'MHF_Steve')}/${size}`;
    return;
  }
  // Keep a picture on screen: use the last head for this account if there is one.
  const known = elybyHeadUrls.get(account.username);
  if (!known) img.removeAttribute('src');
  else if (img.getAttribute('src') !== known) img.src = known;
  elybyHeadUrl(account.username)
    .then((url) => {
      elybyHeadUrls.set(account.username, url);
      if (img.dataset.headFor === account.id && img.getAttribute('src') !== url) img.src = url;
    })
    .catch(() => { if (img.dataset.headFor === account.id) img.dispatchEvent(new Event('error')); });
}

// Coming back from ely.by: pick up a changed skin everywhere.
window.addEventListener('focus', async () => {
  const accounts = await api.getAccounts().catch(() => []);
  const active = accounts.find((a) => a.is_active);
  if (active?.account_type !== 'elyby') return;
  const before = await elybySkinCache.get(active.username)?.catch(() => null);
  const after = await loadElybySkin(active.username, { fresh: true }).catch(() => null);
  // Redraw only if the skin really changed, otherwise every alt-tab flickers.
  if (!after || (before && before.data_url === after.data_url && before.model === after.model)) return;
  const header = document.getElementById('account-header-avatar-img');
  if (header && !shouldUseUnknownProfilePic(active)) setAccountHead(header, active, 32);
  updateSkinMiniPreview();
  if (isDressingRoomOpen()) populateDressingRoomSkins();
});

function isDressingRoomOpen() {
  const panel = document.getElementById('dressing-room-overlay');
  return panel && panel.classList.contains('dr-open');
}

async function openDressingRoomModal() {
  const panel = document.getElementById('dressing-room-overlay');
  const backdrop = document.getElementById('dressing-room-backdrop');
  const modal = panel && panel.querySelector('.dressing-room-modal');
  if (!panel || !modal) return;
  if (isDressingRoomOpen()) return;

  // Remove display:none from both containers so they're in the layout
  panel.classList.remove('hidden');
  if (backdrop) backdrop.classList.remove('hidden');

  // Force a layout reflow so the browser commits transform:translate3d(100%,0,0)
  // BEFORE the open class fires the transition. Mirrors openPanel() exactly.
  void modal.offsetWidth;

  panel.classList.add('dr-open');
  if (backdrop) backdrop.classList.add('dr-backdrop-open');

  // Pause main menu standee while Dressing Room is open
  if (skinMiniPreviewInstance) {
    skinMiniPreviewInstance.renderPaused = true;
  }

  await populateDressingRoomSkins();
}

function closeDressingRoomModal() {
  const panel = document.getElementById('dressing-room-overlay');
  const backdrop = document.getElementById('dressing-room-backdrop');
  const modal = panel && panel.querySelector('.dressing-room-modal');
  if (!panel) return;
  if (!isDressingRoomOpen() && panel.classList.contains('hidden')) return;

  // Remove open class — CSS transition slides modal back to translate3d(100%,0,0)
  panel.classList.remove('dr-open');
  if (backdrop) backdrop.classList.remove('dr-backdrop-open');

  const done = () => {
    panel.classList.add('hidden');
    if (backdrop) backdrop.classList.add('hidden');
  };

  let settled = false;
  if (modal) {
    const onEnd = (e) => {
      if (e && e.target !== modal) return;
      if (settled) return;
      settled = true;
      modal.removeEventListener('transitionend', onEnd);
      done();
    };
    modal.addEventListener('transitionend', onEnd);
  }
  // Fallback in case transitionend never fires
  setTimeout(() => { if (!settled) { settled = true; done(); } }, 300);

  // Resume main menu standee
  showSkinMiniPreview();
}




// Debounced & serialized sync of a locally-imported skin to Mojang's
// servers for Microsoft accounts. Debounced so rapid re-imports/equips
// don't fire overlapping uploads; serialized via a running-promise chain
// so a slow upload can't race a newer one and clobber it out of order.
let _syncSkinToMojangTimer = null;
let _syncSkinToMojangChain = Promise.resolve();

function syncSkinToMojangDebounced(skinPath, skinName, account, delayMs = 600) {
  if (!account || account.account_type !== 'microsoft' || !account.mc_uuid) return;

  if (_syncSkinToMojangTimer) clearTimeout(_syncSkinToMojangTimer);
  _syncSkinToMojangTimer = setTimeout(() => {
    _syncSkinToMojangTimer = null;
    _syncSkinToMojangChain = _syncSkinToMojangChain
      .catch(() => {}) // don't let a prior failure block the next sync
      .then(async () => {
        try {
          const stem = skinPath.split(/[\\/]/).pop().replace(/\.png$/i, '');
          await api.uploadSkinToMojang(skinPath, await resolveSkinModel(stem, skinFileUrl(skinPath)), account.id);
          showToast(`Skin "${skinName}" synced to Mojang servers!`, 'success');
        } catch (err) {
          console.warn('Mojang skin sync failed:', err);
          showToast(`Mojang rejected skin sync: ${err}`, 'error');
        }
      });
  }, delayMs);
}

function setDressingRoomBusy(busy, message = 'Updating Mojang servers…') {
  const overlay = document.getElementById('dressing-room-busy-overlay');
  const textEl = document.getElementById('dressing-room-busy-text');
  const modal = document.querySelector('.dressing-room-modal');
  if (textEl && message) textEl.textContent = message;
  if (overlay) {
    overlay.classList.toggle('hidden', !busy);
  }
  if (modal) {
    modal.style.pointerEvents = busy ? 'none' : 'auto';
  }
}

/// Shows the account's current ely.by skin as a still 3D card.
async function showElybySkin(grid, active, run) {
  try {
    const skin = await loadElybySkin(active.username, { fresh: true });
    if (run !== skinGridRun) return;

    const card = document.createElement('div');
    card.className = 'dressing-room-skin-card equipped';
    card.innerHTML = `
      <span class="dressing-room-card-badge">EQUIPPED</span>
      <div class="dressing-room-card-canvas-wrap"><canvas class="dressing-room-card-canvas"></canvas></div>
      <span class="dressing-room-skin-name"></span>`;
    card.querySelector('.dressing-room-skin-name').textContent = active.username;
    grid.prepend(card);
    await renderSkinSnapshot(card.querySelector('canvas'), {
      skinUrl: skin.data_url,
      model: skin.model,
    });
    await updateSkinMiniPreview();
  } catch (err) {
    console.warn('Could not show the ely.by skin:', err);
    setSkinStatus(`Could not load your Ely.by skin: ${err}`);
  }
}

// Only the newest call may draw the grid.
let skinGridRun = 0;

/// Checks the online skin and removes duplicates after the saved skins are on
/// screen, and redraws only if that changed something.
async function refreshSkinsInBackground(active, shownPaths, run) {
  const changed = await syncRemoteSkin(active);
  if (changed) updateSkinMiniPreview();
  const result = await tidySkins(active).catch(() => null);
  if (run !== skinGridRun || !result) return;
  const paths = result.skins.map((s) => s.path).sort().join('|');
  if (changed || paths !== shownPaths) await populateDressingRoomSkins({ refresh: false });
}

async function populateDressingRoomSkins({ refresh = true } = {}) {
  const grid = document.getElementById('dressing-room-skins-grid');
  if (!grid) return;

  const run = ++skinGridRun;
  const accounts = await api.getAccounts().catch(() => []);
  if (run !== skinGridRun) return;
  const active = accounts.find(a => a.is_active);
  loadSkinSettingsForAccount(active);

  const toolbar = document.getElementById('dressing-skin-toolbar');
  if (toolbar) {
    const canChange = active && active.account_type === 'microsoft' && active.mc_uuid;
    toolbar.style.display = canChange || active?.account_type === 'elyby' ? 'flex' : 'none';
  }
  // Slim arms comes from ely.by itself, so there is nothing to toggle here.
  const slimBtn = document.getElementById('btn-dressing-slim');
  if (slimBtn) slimBtn.style.display = active?.account_type === 'elyby' ? 'none' : '';

  const addSkinBtn = document.getElementById('btn-dressing-add-skin');
  const isOffline = !active || active.account_type === 'offline' || !active.mc_uuid;
  const isElyby = active && active.account_type === 'elyby';

  if (isElyby) {
    if (addSkinBtn) addSkinBtn.style.display = 'none';
    const note = document.createElement('div');
    note.className = 'dressing-room-empty-center';
    note.style.gridColumn = '1 / -1';
    grid.innerHTML = '';
    note.innerHTML = `
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="margin-bottom:10px; opacity:0.6;"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
      <span>To change your skin, go to <button type="button" class="dressing-room-note-link" id="dressing-room-elyby-skin-link">ely.by/skins</button>. It updates here when you come back.</span>
    `;
    grid.appendChild(note);
    showElybySkin(grid, active, run);
    document.getElementById('dressing-room-elyby-skin-link')?.addEventListener('click', () => {
      invoke('open_url_in_browser', { url: 'https://ely.by/skins' }).catch((e) => {
        console.error('Failed to open browser for Ely.by skins page:', e);
      });
    });
    return;
  }

  if (isOffline) {
    if (addSkinBtn) addSkinBtn.style.display = 'none';
    const note = document.createElement('div');
    note.className = 'dressing-room-empty-center';
    note.style.gridColumn = '1 / -1';
    grid.innerHTML = '';
    note.innerHTML = `
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="margin-bottom:10px; opacity:0.6;"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
      <span>You're using an offline account — you can't change your skin. Sign in with a Microsoft account, or use Ely.by's skin system with another account, to set a custom skin.</span>
    `;
    grid.appendChild(note);
    return;
  }

  if (addSkinBtn) addSkinBtn.style.display = '';

  // Draw the saved skins straight away; nothing here waits for the network.
  let skins = await api.listSkins().catch(() => []);
  if (run !== skinGridRun) return;
  const shownPaths = skins.map((s) => s.path).sort().join('|');
  skins.sort((a, b) => b.modified - a.modified);
  skins = applySkinNames(skins);
  grid.innerHTML = '';

  if (!skins || skins.length === 0) {
    const emptyNotice = document.createElement('div');
    emptyNotice.className = 'skin-control-label';
    emptyNotice.style.gridColumn = '1 / -1';
    emptyNotice.style.padding = '24px 0';
    emptyNotice.textContent = 'No skins stored in skins folder yet. Click "Add a Skin" to import your Minecraft skin (.png)!';
    grid.appendChild(emptyNotice);
    if (refresh) refreshSkinsInBackground(active, shownPaths, run);
    return;
  }

  for (const skin of skins) {
    const card = document.createElement('div');
    card.className = 'dressing-room-skin-card';
    card.dataset.skinId = skin.id;
    card.dataset.skinPath = skin.path;

    const isEquipped = (currentSkinEquippedPath && (currentSkinEquippedPath === skin.path || currentSkinEquippedId === skin.id))
      || (!currentSkinEquippedPath && active && skin.id === active.username);

    if (isEquipped) {
      card.classList.add('equipped');
    }

    // Equipped badge
    const badge = document.createElement('span');
    badge.className = 'dressing-room-card-badge';
    badge.textContent = 'EQUIPPED';
    card.appendChild(badge);

    // Delete button
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'dressing-room-card-delete-btn';
    deleteBtn.title = 'Delete Skin';
    deleteBtn.innerHTML = '✕';
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.deleteSkin(skin.path);
        forgetSkin(skin.id);
        showToast(`Deleted skin "${skin.name}"`, 'success');
        if (currentSkinEquippedPath === skin.path) {
          currentSkinEquippedPath = null;
          currentSkinEquippedId = null;
          currentSkinEquippedName = null;
          saveSkinSettingsForAccount(active, {
            equippedSkinPath: null,
            equippedSkinId: null,
            equippedSkinName: null,
          });
          updateSkinMiniPreview();
        }
        await populateDressingRoomSkins();
      } catch (err) {
        showToast(`Failed to delete skin: ${err}`, 'error');
      }
    });
    card.appendChild(deleteBtn);

    // Canvas container
    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'dressing-room-card-canvas-wrap';
    const canvas = document.createElement('canvas');
    canvas.className = 'dressing-room-card-canvas';
    canvas.width = 100;
    canvas.height = 128;
    canvasWrap.appendChild(canvas);
    card.appendChild(canvasWrap);

    // Skin label
    const nameLabel = document.createElement('span');
    nameLabel.className = 'dressing-room-skin-name';
    nameLabel.textContent = skin.name || skin.id;
    nameLabel.title = skin.name || skin.id;
    card.appendChild(nameLabel);

    // Rename button: edit the name in place
    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'dressing-room-card-rename-btn';
    renameBtn.title = 'Rename Skin';
    renameBtn.textContent = '✎';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (card.querySelector('.dressing-room-rename-input')) return;
      const input = document.createElement('input');
      input.className = 'dressing-room-rename-input';
      input.maxLength = 32;
      input.value = skin.name;
      let done = false;
      const finish = (save, keepOpen) => {
        if (done) return;
        const name = input.value.trim();
        if (save && name && name !== skin.name) {
          if (!renameSkin(skins, skin.id, name)) {
            setSkinStatus('That name is already used');
            if (keepOpen) return;
          } else {
            skin.name = name;
            nameLabel.textContent = name;
            nameLabel.title = name;
            setSkinStatus('Renamed');
          }
        }
        done = true;
        input.replaceWith(nameLabel);
      };
      input.addEventListener('click', (ev) => ev.stopPropagation());
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') finish(true, true);
        if (ev.key === 'Escape') finish(false);
      });
      input.addEventListener('blur', () => finish(true, false));
      nameLabel.replaceWith(input);
      input.select();
    });
    card.appendChild(renameBtn);

    renderSkinSnapshot(canvas, { skinUrl: skinFileUrl(skin.path), model: getSkinModel(skin.id) })
      .catch((err) => console.warn('Failed to draw skin preview:', err));

    // Click handler -> equip skin (only equips after server confirms)
    card.addEventListener('click', async () => {
      if (card.classList.contains('equipped') || skinRequestBusy) return;

      const isMsa = active && active.account_type === 'microsoft' && active.mc_uuid;

      if (isMsa) {
        setSkinStatus(`Equipping ${skin.name}…`, true);
        try {
          await api.uploadSkinToMojang(skin.path, await resolveSkinModel(skin.id, skinFileUrl(skin.path)), active.id);
          showToast(`Skin "${skin.name}" accepted by Mojang and equipped!`, 'success');
        } catch (err) {
          console.warn('Mojang skin upload rejected:', err);
          showToast(`Mojang rejected skin upload: ${err}`, 'error');
          setSkinStatus('');
          return; // Do NOT equip locally if rejected by server
        }
        setSkinStatus('');
      }

      // Apply locally once confirmed
      currentSkinEquippedPath = skin.path;
      currentSkinEquippedId = skin.id;
      currentSkinEquippedName = skin.name;
      currentSkinAnonSkin = false;

      saveSkinSettingsForAccount(active, {
        equippedSkinPath: skin.path,
        equippedSkinId: skin.id,
        equippedSkinName: skin.name,
        anonSkin: false,
      });

      // Update equipped class across cards
      grid.querySelectorAll('.dressing-room-skin-card').forEach(c => c.classList.remove('equipped'));
      card.classList.add('equipped');
      syncSlimToggle();

      // Update main menu 3D player standee
      const assetUrl = skinFileUrl(skin.path);
      if (skinMiniPreviewInstance) {
        try {
          currentMiniPreviewSkinUrl = assetUrl;
          await skinMiniPreviewInstance.loadSkin(assetUrl, { model: getSkinModel(skin.id) || 'auto-detect' });
        } catch (err) {
          console.warn('Could not sync mini preview skin:', err);
        }
      }

      if (!isMsa) {
        showToast(`Equipped skin "${skin.name}"`, 'success');
      }
    });

    grid.appendChild(card);
  }
  syncSlimToggle();
  if (refresh) refreshSkinsInBackground(active, shownPaths, run);
}

// Capes cache & fetch state: fetched only when launcher opens or when switching accounts
let currentAccountCapesCache = {
  accountId: null,
  capes: null,
  error: null,
  loading: false,
};
let lastCapesManualRefreshTime = 0;
let capesCooldownInterval = null;

async function fetchCapesForActiveAccount(force = false) {
  const accounts = await api.getAccounts().catch(() => []);
  const active = accounts.find(a => a.is_active);

  if (!active || active.account_type === 'offline' || !active.mc_uuid || active.account_type === 'elyby') {
    currentAccountCapesCache = { accountId: active ? active.id : null, capes: [], error: null, loading: false };
    return currentAccountCapesCache;
  }

  // If already loaded for this active account and not forced, return cached
  if (!force && currentAccountCapesCache.accountId === active.id && currentAccountCapesCache.capes !== null) {
    return currentAccountCapesCache;
  }

  currentAccountCapesCache.accountId = active.id;
  currentAccountCapesCache.loading = true;
  currentAccountCapesCache.error = null;

  try {
    const capes = await Promise.race([
      api.getAccountCapes(active.id),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Cape request timed out')), 20000)),
    ]);
    currentAccountCapesCache.capes = capes || [];
    currentAccountCapesCache.error = null;
  } catch (err) {
    console.warn('Failed to fetch capes for account:', err);
    currentAccountCapesCache.error = String(err);
    currentAccountCapesCache.capes = null;
  } finally {
    currentAccountCapesCache.loading = false;
  }

  return currentAccountCapesCache;
}

function updateCapesRefreshCooldownUI() {
  const btn = document.getElementById('btn-refresh-capes');
  const cooldownText = document.getElementById('dressing-room-capes-cooldown');
  if (!btn) return;

  const COOLDOWN_MS = 60 * 1000;
  const elapsed = Date.now() - lastCapesManualRefreshTime;
  const remaining = Math.max(0, Math.ceil((COOLDOWN_MS - elapsed) / 1000));

  if (remaining > 0) {
    btn.disabled = true;
    if (cooldownText) cooldownText.textContent = `Wait ${remaining}s`;
  } else {
    btn.disabled = false;
    if (cooldownText) cooldownText.textContent = '';
    if (capesCooldownInterval) {
      clearInterval(capesCooldownInterval);
      capesCooldownInterval = null;
    }
  }
}

// The previews always show something, even if the standee setting is "None".
function getPreviewEquipment() {
  return currentSkinEquipType === 'elytra' ? 'elytra' : 'cape';
}

function syncDressingEquipToggle() {
  const btn = document.getElementById('btn-dressing-elytra');
  if (!btn) return;
  const on = getPreviewEquipment() === 'elytra';
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', String(on));
}

// Cape changes show a small status line instead of covering the whole panel.
let capeRequestBusy = false;
function setCapeStatus(text, busy = false) {
  capeRequestBusy = busy;
  const el = document.getElementById('dressing-cape-status');
  if (el) el.textContent = text;
}

async function populateDressingRoomCapes(forceRefresh = false) {
  const grid = document.getElementById('dressing-room-capes-grid');
  const footer = document.getElementById('dressing-room-capes-footer');
  if (!grid) return;

  grid.innerHTML = '';
  updateCapesRefreshCooldownUI();

  const accounts = await api.getAccounts().catch(() => []);
  const active = accounts.find(a => a.is_active);
  const isOffline = !active || active.account_type === 'offline' || !active.mc_uuid;
  const isElyby = active && active.account_type === 'elyby';

  syncDressingEquipToggle();

  if (footer) {
    footer.style.display = (isOffline || isElyby) ? 'none' : 'flex';
  }

  if (isElyby) {
    const note = document.createElement('div');
    note.className = 'dressing-room-empty-center';
    note.innerHTML = `
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="margin-bottom:10px; opacity:0.6;"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
      <span>Ely.by doesn't support custom capes — it can only show a cape already tied to a Mojang account, and there's no way to set one from here.</span>
    `;
    grid.appendChild(note);
    return;
  }

  if (isOffline) {
    const note = document.createElement('div');
    note.className = 'dressing-room-empty-center';
    note.innerHTML = `
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="margin-bottom:10px; opacity:0.6;"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
      <span>Sign in with a Microsoft account to view and equip your official Mojang capes.</span>
    `;
    grid.appendChild(note);
    return;
  }

  // If forceRefresh, or if no data/error yet or different account, fetch
  if (forceRefresh || currentAccountCapesCache.accountId !== active.id || (currentAccountCapesCache.capes === null && !currentAccountCapesCache.error)) {
    // Show Loading State
    const loading = document.createElement('div');
    loading.className = 'dressing-room-empty-center';
    loading.innerHTML = `
      <span class="msa-device-spinner" style="width:28px; height:28px; border-radius:50%; border:3px solid var(--accent); border-top-color:transparent; display:inline-block; animation: msa-spin 0.8s linear infinite; margin-bottom:12px;"></span>
      <span>Fetching official Mojang capes…</span>
    `;
    grid.appendChild(loading);

    await fetchCapesForActiveAccount(forceRefresh);
    grid.innerHTML = '';
  }

  if (currentAccountCapesCache.error) {
    const errNotice = document.createElement('div');
    errNotice.className = 'dressing-room-empty-center';
    errNotice.innerHTML = `
      <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="var(--danger, #ef4444)" stroke-width="1.5" style="margin-bottom:10px;"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
      <span>Could not load capes from Mojang: ${escapeHtml(currentAccountCapesCache.error)}</span>
      <button type="button" class="dressing-room-retry-btn" id="btn-retry-fetch-capes">
        <svg viewBox="0 0 24 24" fill="none" width="14" height="14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"/>
        </svg>
        <span>Retry</span>
      </button>
    `;
    grid.appendChild(errNotice);

    errNotice.querySelector('#btn-retry-fetch-capes')?.addEventListener('click', () => {
      populateDressingRoomCapes(true);
    });
    return;
  }

  const capes = currentAccountCapesCache.capes || [];
  const activeCape = capes.find(c => c.state === 'ACTIVE');

  // Put the equipped cape on the 3D player too. Without this, capes that only
  // arrived after a Retry or Refresh showed as cards but not on the player.
  if (skinMiniPreviewInstance && !currentSkinAnonSkin) {
    if (activeCape && activeCape.url) {
      skinMiniPreviewInstance.loadCape(activeCape.url, { backEquipment: currentSkinEquipType })
        .catch((err) => console.warn('Could not show the equipped cape:', err));
    } else {
      skinMiniPreviewInstance.resetCape();
    }
  }

  // 1. "None / Unequip" Card
  const noneCard = document.createElement('div');
  noneCard.className = 'dressing-room-skin-card';
  if (!activeCape) {
    noneCard.classList.add('equipped');
  }

  const noneBadge = document.createElement('span');
  noneBadge.className = 'dressing-room-card-badge';
  noneBadge.textContent = 'EQUIPPED';
  noneCard.appendChild(noneBadge);

  const noneCanvasWrap = document.createElement('div');
  noneCanvasWrap.className = 'dressing-room-card-canvas-wrap';
  noneCanvasWrap.style.display = 'flex';
  noneCanvasWrap.style.flexDirection = 'column';
  noneCanvasWrap.style.alignItems = 'center';
  noneCanvasWrap.style.justifyContent = 'center';
  noneCanvasWrap.style.color = 'var(--text-muted)';
  noneCanvasWrap.innerHTML = `
    <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.6;"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>
    <span style="font-size:11px; margin-top:8px; opacity:0.8;">No Cape</span>
  `;
  noneCard.appendChild(noneCanvasWrap);

  const noneLabel = document.createElement('span');
  noneLabel.className = 'dressing-room-skin-name';
  noneLabel.textContent = 'None (Unequip)';
  noneCard.appendChild(noneLabel);

  noneCard.addEventListener('click', async () => {
    if (noneCard.classList.contains('equipped')) return;

    if (capeRequestBusy) return;
    setCapeStatus('Removing cape…', true);
    try {
      await api.equipMojangCape(null, active.id);
      showToast('Cape unequipped on Mojang servers!', 'success');
      // Update cache
      if (currentAccountCapesCache.capes) {
        currentAccountCapesCache.capes.forEach(c => { c.state = 'INACTIVE'; });
      }
    } catch (err) {
      console.warn('Failed to unequip cape:', err);
      showToast(`Failed to unequip cape on Mojang: ${err}`, 'error');
      setCapeStatus('');
      return; // Do NOT update equipped UI if rejected by server
    }
    setCapeStatus('');

    grid.querySelectorAll('.dressing-room-skin-card').forEach(c => c.classList.remove('equipped'));
    noneCard.classList.add('equipped');

    // Force clear cape on 3D player standee
    if (skinMiniPreviewInstance) {
      skinMiniPreviewInstance.resetCape();
      if (skinMiniPreviewInstance.playerObject) {
        if (skinMiniPreviewInstance.playerObject.cape) skinMiniPreviewInstance.playerObject.cape.visible = false;
        if (skinMiniPreviewInstance.playerObject.elytra) skinMiniPreviewInstance.playerObject.elytra.visible = false;
      }
    }
  });

  grid.appendChild(noneCard);

  // 2. Render each owned cape
  if (!capes || capes.length === 0) {
    return;
  }

  for (const cape of capes) {
    const card = document.createElement('div');
    card.className = 'dressing-room-skin-card';
    card.dataset.capeId = cape.id;

    const isEquipped = cape.state === 'ACTIVE';
    if (isEquipped) {
      card.classList.add('equipped');
    }

    // Equipped badge
    const badge = document.createElement('span');
    badge.className = 'dressing-room-card-badge';
    badge.textContent = 'EQUIPPED';
    card.appendChild(badge);

    // Cape preview container
    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'dressing-room-card-canvas-wrap';
    const canvas = document.createElement('canvas');
    canvas.className = 'dressing-room-card-canvas';
    canvas.width = 100;
    canvas.height = 128;
    canvasWrap.appendChild(canvas);
    card.appendChild(canvasWrap);

    // Cape label
    const nameLabel = document.createElement('span');
    nameLabel.className = 'dressing-room-skin-name';
    nameLabel.textContent = cape.alias || 'Minecraft Cape';
    nameLabel.title = cape.alias || 'Minecraft Cape';
    card.appendChild(nameLabel);

    // Render the cape / elytra on a draggable 3D player
    createSkinCard(canvas, {
      skinUrl: currentMiniPreviewSkinUrl || defaultOfflineSkin,
      fallbackSkinUrl: defaultOfflineSkin,
      capeUrl: cape.url,
      equipment: getPreviewEquipment(),
      model: getSkinModel(currentSkinEquippedId),
    }).catch((err) => console.warn('Failed to load cape preview:', err));

    // Click handler -> Equip Cape on Mojang servers (only updates after server confirms)
    card.addEventListener('click', async () => {
      if (card.classList.contains('equipped')) return;

      if (capeRequestBusy) return;
      setCapeStatus(`Equipping ${cape.alias || 'cape'}…`, true);
      try {
        await api.equipMojangCape(cape.id, active.id);
        showToast(`Equipped "${cape.alias || 'Cape'}" on Mojang servers!`, 'success');
        // Update cache
        if (currentAccountCapesCache.capes) {
          currentAccountCapesCache.capes.forEach(c => {
            c.state = (c.id === cape.id) ? 'ACTIVE' : 'INACTIVE';
          });
        }
      } catch (err) {
        console.warn('Failed to equip cape on Mojang:', err);
        showToast(`Failed to equip cape on Mojang: ${err}`, 'error');
        setCapeStatus('');
        return; // Do NOT update equipped UI if rejected by server
      }
      setCapeStatus('');

      grid.querySelectorAll('.dressing-room-skin-card').forEach(c => c.classList.remove('equipped'));
      card.classList.add('equipped');

      if (skinMiniPreviewInstance) {
        skinMiniPreviewInstance.loadCape(cape.url, { backEquipment: currentSkinEquipType }).catch(() => {});
        if (skinMiniPreviewInstance.playerObject) {
        }
      }
    });

    grid.appendChild(card);
  }
}

function initDressingRoomUI() {
  const overlay = document.getElementById('dressing-room-overlay');
  if (!overlay) return;
  initDressingLayout();
  initDressingStage({
    getStandee: () => skinMiniPreviewInstance,
    getName: () => skinMiniPreviewInstance?.nameTagName,
  });

  // Close handlers
  document.getElementById('btn-close-dressing-room')?.addEventListener('click', closeDressingRoomModal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeDressingRoomModal();
  });

  // Tab switching (Skins / Capes)
  const tabs = document.getElementById('dressing-room-tabs');
  if (tabs) {
    tabs.querySelectorAll('.dressing-room-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.dressingTab;
        tabs.querySelectorAll('.dressing-room-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        overlay.querySelectorAll('.dressing-room-section').forEach(sec => {
          sec.classList.toggle('active', sec.dataset.dressingSection === target);
        });
        if (target === 'capes') {
          populateDressingRoomCapes();
        }
      });
    });
  }

  // Elytra on/off button: updates the cards, the standee and the saved setting
  document.querySelectorAll('#btn-dressing-elytra').forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentSkinEquipType = getPreviewEquipment() === 'elytra' ? 'cape' : 'elytra';
      syncDressingEquipToggle();
      setCardsEquipment(currentSkinEquipType);

      const accounts = await api.getAccounts().catch(() => []);
      saveSkinSettingsForAccount(accounts.find(a => a.is_active));
      const activeCape = (currentAccountCapesCache.capes || []).find(c => c.state === 'ACTIVE');
      if (activeCape && skinMiniPreviewInstance) {
        skinMiniPreviewInstance.playerObject.backEquipment = currentSkinEquipType;
      }
      const s = await api.getSettings().catch(() => null);
      if (s) {
        s.skin_equip_type = currentSkinEquipType;
        await api.saveSettings(s).catch(() => {});
      }
    });
  });

  document.getElementById('btn-dressing-slim')?.addEventListener('click', toggleSlimArms);
  document.getElementById('btn-refresh-skins')?.addEventListener('click', (e) => refreshSkins(e.currentTarget));

  // "Add a Skin" button
  const addBtn = document.getElementById('btn-dressing-add-skin');
  const fileInput = document.getElementById('dressing-skin-file-input');

  const handleImport = async (sourcePath) => {
    if (!sourcePath) return;
    try {
      let imported = await api.importSkin(sourcePath);
      const before = await api.listSkins();
      const others = before.filter((x) => x.path !== imported.path).map((x) => x.path);
      const { survivorOf } = await dedupeSkins(api, skinFileUrl, others);
      const existing = survivorOf.get(imported.path);
      if (existing) imported = existing;

      showToast(existing ? 'That skin was already saved' : `Added skin "${imported.name}"!`, 'success');

      // Automatically equip the newly imported skin
      const accounts = await api.getAccounts().catch(() => []);
      const active = accounts.find(a => a.is_active);
      if (active) {
        currentSkinEquippedPath = imported.path;
        currentSkinEquippedId = imported.id;
        currentSkinEquippedName = imported.name;
        currentSkinAnonSkin = false;
        saveSkinSettingsForAccount(active, {
          equippedSkinPath: imported.path,
          equippedSkinId: imported.id,
          equippedSkinName: imported.name,
          anonSkin: false,
        });
        updateSkinMiniPreview();

        // Debounced & serialized sync to Mojang servers if this is a Microsoft account
        syncSkinToMojangDebounced(imported.path, imported.name, active);
      }
      await populateDressingRoomSkins();
    } catch (err) {
      showToast(`Failed to add skin: ${err}`, 'error');
    }
  };

  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      try {
        let selected = null;
        if (window.__TAURI__ && window.__TAURI__.dialog && window.__TAURI__.dialog.open) {
          selected = await window.__TAURI__.dialog.open({
            title: 'Select Minecraft Skin (.png)',
            filters: [{ name: 'Minecraft Skin (*.png)', extensions: ['png'] }],
            multiple: false,
          });
        }
        if (selected) {
          await handleImport(selected);
        } else if (!window.__TAURI__ || !window.__TAURI__.dialog) {
          fileInput?.click();
        }
      } catch (err) {
        showToast(`Failed to open file dialog: ${err}`, 'error');
      }
    });
  }

  // Fallback file input change
  if (fileInput && !fileInput.dataset.bound) {
    fileInput.dataset.bound = '1';
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      if (file.path) {
        await handleImport(file.path);
      }
      fileInput.value = '';
    });
  }

  // Refresh Capes button (1-minute cooldown)
  const refreshCapesBtn = document.getElementById('btn-refresh-capes');
  if (refreshCapesBtn && !refreshCapesBtn.dataset.bound) {
    refreshCapesBtn.dataset.bound = '1';
    refreshCapesBtn.addEventListener('click', async () => {
      const COOLDOWN_MS = 60 * 1000;
      if (Date.now() - lastCapesManualRefreshTime < COOLDOWN_MS) {
        updateCapesRefreshCooldownUI();
        return;
      }
      lastCapesManualRefreshTime = Date.now();
      refreshCapesBtn.classList.add('spinning');
      updateCapesRefreshCooldownUI();

      if (capesCooldownInterval) clearInterval(capesCooldownInterval);
      capesCooldownInterval = setInterval(updateCapesRefreshCooldownUI, 1000);

      try {
        await populateDressingRoomCapes(true);
      } finally {
        refreshCapesBtn.classList.remove('spinning');
      }
    });
  }
}

function initSkinViewerUI() {
  const overlay = document.getElementById('skin-viewer-overlay');
  if (!overlay) return;

  // Close handlers
  document.getElementById('btn-close-skin-viewer')?.addEventListener('click', closeSkinViewerModal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeSkinViewerModal();
  });

  // Animation selection buttons
  overlay.querySelectorAll('#skin-anim-buttons .skin-anim-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const animName = btn.dataset.anim;
      overlay.querySelectorAll('#skin-anim-buttons .skin-anim-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinAnimName = animName;
    });
  });

  // Speed selection buttons
  overlay.querySelectorAll('#skin-speed-group .skin-speed-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const speed = parseFloat(btn.dataset.speed) || 1.0;
      overlay.querySelectorAll('#skin-speed-group .skin-speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinSpeed = speed;
    });
  });

  // Facing direction buttons (Left / Right / Camera)
  overlay.querySelectorAll('#skin-facing-group .skin-speed-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const facing = btn.dataset.facing || 'left';
      overlay.querySelectorAll('#skin-facing-group .skin-speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinFacing = facing;
      // Apply immediately so the preview reflects the choice right away —
      // previously this only took effect after hitting Apply, which made
      // the buttons look broken/unresponsive.
      if (skinMiniPreviewInstance && skinMiniPreviewInstance.playerObject) {
        skinMiniPreviewInstance.playerObject.rotation.y = getFacingYaw(currentSkinFacing);
      }
    });
  });

  // Back equipment type buttons (Cape / Elytra / None)
  overlay.querySelectorAll('#skin-equip-group .skin-speed-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const equip = btn.dataset.equip || 'cape';
      overlay.querySelectorAll('#skin-equip-group .skin-speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinEquipType = equip;
      // Apply immediately so the preview reflects the choice right away —
      // previously this only took effect after hitting Apply.
      if (skinMiniPreviewInstance) {
        try {
          const accounts = await api.getAccounts().catch(() => []);
          const active = accounts.find(a => a.is_active);
          const isOffline = !active || active.account_type === 'offline' || !active.mc_uuid;
          if (equip === 'none') {
            await skinMiniPreviewInstance.loadCape(null);
          } else if (isOffline) {
            await skinMiniPreviewInstance.loadCape(PRESET_CAPES.vanilla, { backEquipment: equip });
          } else {
            await loadEquippedCapeOnStandee(equip);
          }
        } catch (_) {}
      }
    });
  });

  // Anonymous Skin buttons (My Skin / Unknown Skin) — freely switchable
  // for both offline and Microsoft accounts.
  overlay.querySelectorAll('#skin-anon-skin-group .skin-speed-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      overlay.querySelectorAll('#skin-anon-skin-group .skin-speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinAnonSkin = (btn.dataset.anonSkin === 'true');
    });
  });

  // Anonymous Nametag buttons (My Nametag / Unknown Nametag)
  overlay.querySelectorAll('#skin-anon-tag-group .skin-speed-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      overlay.querySelectorAll('#skin-anon-tag-group .skin-speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinAnonTag = (btn.dataset.anonTag === 'true');
    });
  });

  // Anonymous Profile Picture buttons (Use My Picture / Use Unknown) — only
  // update the header avatar preview here; don't call refreshAccountUI()
  // (it reloads settings from storage and would stomp this unsaved change
  // before Apply gets a chance to persist it).
  overlay.querySelectorAll('#skin-anon-pic-group .skin-speed-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      overlay.querySelectorAll('#skin-anon-pic-group .skin-speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSkinAnonPic = (btn.dataset.anonPic === 'true');
      previewHeaderAvatarUnknownState(currentSkinAnonPic).catch(() => {});
    });
  });

  // Apply Button — sync all settings to standee preview, save per account and globally, and close modal
  document.getElementById('btn-skin-apply')?.addEventListener('click', async () => {
    const accounts = await api.getAccounts().catch(() => []);
    const active = accounts.find(a => a.is_active);

    // Save per-account settings
    saveSkinSettingsForAccount(active);

    if (skinMiniPreviewInstance) {
      // Sync animation & speed
      const anim = createSkinAnimation(currentSkinAnimName);
      if (anim) anim.speed = currentSkinSpeed;
      skinMiniPreviewInstance.animation = anim;
      skinMiniPreviewInstance.renderPaused = false;

      // Sync facing angle & position
      if (skinMiniPreviewInstance.playerObject) {
        skinMiniPreviewInstance.playerObject.rotation.y = getFacingYaw(currentSkinFacing);
      }
      if (skinMiniPreviewInstance.playerWrapper) {
        skinMiniPreviewInstance.playerWrapper.position.y = -1.5;
      }
    }

    // Save to settings.json
    try {
      const settings = await api.getSettings().catch(() => ({}));
      settings.skin_animation = currentSkinAnimName;
      settings.skin_speed = currentSkinSpeed;
      settings.skin_facing = currentSkinFacing;
      settings.skin_equip_type = currentSkinEquipType;
      settings.skin_anonymous_skin = currentSkinAnonSkin;
      settings.skin_anonymous_nametag = currentSkinAnonTag;
      settings.skin_anonymous_pic = currentSkinAnonPic;
      await api.saveSettings(settings);
    } catch (err) {
      console.warn('Could not save skin settings to settings.json:', err);
    }

    // Refresh standee + header avatar with new skin/tag/picture settings
    await refreshAccountUI();

    closeSkinViewerModal();
    showToast('Skin settings saved for this account!', 'success');
  });
}

// ═══════════════════════════════════════════════════════════════════
// Non-Interactive 3D Skin Mini Preview (Instance Details Pane)
// ═══════════════════════════════════════════════════════════════════

let skinMiniPreviewInstance = null;
let skinMiniPreviewResizeObserver = null;
let currentMiniPreviewSkinUrl = null;

// Drag on the standee to orbit the camera around the player. After release the
// camera waits briefly, then eases back to its starting angle. The listeners
// live on the wrap (which survives renderer rebuilds) and always read the
// current `skinMiniPreviewInstance`.
function bindSkinMiniPreviewDrag(wrap) {
  if (!wrap || wrap.dataset.orbitBound) return;
  wrap.dataset.orbitBound = '1';

  const RETURN_DELAY_MS = 1000;
  const RETURN_DURATION_MS = 600;
  const DRAG_THRESHOLD_PX = 4;
  const RADIANS_PER_PX = 0.012;

  let viewer = null; // renderer whose camera is currently moved
  let home = null;   // its resting camera angle { theta, phi }
  let pointer = null;
  let dragged = false;
  let timer = null;
  let raf = null;

  const readAngle = (cam) => {
    const { x, y, z } = cam.position;
    return { theta: Math.atan2(x, z), phi: Math.acos(y / Math.hypot(x, y, z)) };
  };

  const setAngle = (v, theta, phi) => {
    const r = v.camera.position.length();
    v.camera.position.set(
      r * Math.sin(phi) * Math.sin(theta),
      r * Math.cos(phi),
      r * Math.sin(phi) * Math.cos(theta)
    );
    v.camera.lookAt(0, 0, 0);
  };

  const stopReturn = () => {
    clearTimeout(timer);
    cancelAnimationFrame(raf);
  };

  const easeHome = () => {
    const v = viewer;
    const from = readAngle(v.camera);
    // Take the shortest way round, even after several full spins.
    const dTheta = Math.atan2(Math.sin(home.theta - from.theta), Math.cos(home.theta - from.theta));
    const start = performance.now();
    const step = (now) => {
      if (v !== skinMiniPreviewInstance) return;
      const t = Math.min(1, Math.max(0, (now - start) / RETURN_DURATION_MS));
      const k = 1 - Math.pow(1 - t, 3);
      setAngle(v, from.theta + dTheta * k, from.phi + (home.phi - from.phi) * k);
      if (t < 1) raf = requestAnimationFrame(step);
      else viewer = null;
    };
    raf = requestAnimationFrame(step);
  };

  wrap.addEventListener('pointerdown', (e) => {
    dragged = false;
    if (e.button !== 0 || !skinMiniPreviewInstance) return;
    stopReturn();
    // Keep the original resting angle if grabbed again before it got back.
    if (viewer !== skinMiniPreviewInstance) {
      viewer = skinMiniPreviewInstance;
      home = readAngle(viewer.camera);
    }
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    wrap.setPointerCapture(e.pointerId);
  });

  wrap.addEventListener('pointermove', (e) => {
    if (!pointer || e.pointerId !== pointer.id || viewer !== skinMiniPreviewInstance) return;
    const dx = e.clientX - pointer.x;
    const dy = e.clientY - pointer.y;
    if (!dragged && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    dragged = true;
    wrap.classList.add('dragging');
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    const a = readAngle(viewer.camera);
    // Clamp the tilt so the camera can't flip over the top or bottom.
    const phi = Math.min(Math.PI - 0.35, Math.max(0.35, a.phi - dy * RADIANS_PER_PX));
    setAngle(viewer, a.theta - dx * RADIANS_PER_PX, phi);
  });

  const release = (e) => {
    if (!pointer || e.pointerId !== pointer.id) return;
    pointer = null;
    wrap.classList.remove('dragging');
    if (viewer && viewer === skinMiniPreviewInstance) {
      timer = setTimeout(easeHome, RETURN_DELAY_MS);
    }
  };
  wrap.addEventListener('pointerup', release);
  wrap.addEventListener('pointercancel', release);
  wrap.addEventListener('lostpointercapture', release);

  // A drag must not count as a click (which opens the Dressing Room).
  wrap.addEventListener('click', (e) => {
    if (!dragged) return;
    dragged = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

async function initSkinMiniPreview() {
  const canvas = document.getElementById('skin-mini-preview-canvas');
  const wrap = document.getElementById('skin-mini-preview-wrap');
  if (!canvas || !wrap || skinMiniPreviewInstance) return;

  const accounts = await api.getAccounts().catch(() => []);
  const active = accounts.find(a => a.is_active);
  const globalSettings = await api.getSettings().catch(() => null);

  // Load active account's skin settings
  loadSkinSettingsForAccount(active, globalSettings);

  const w = wrap.clientWidth || 440;
  const h = wrap.clientHeight || 560;

  const anim = createSkinAnimation(currentSkinAnimName);
  if (anim) anim.speed = currentSkinSpeed;

  // Bound once per canvas element (which persists across reinits, since
  // reinit just fetches the same DOM node again) rather than re-added
  // every time this function runs — otherwise a canvas that's been
  // rebuilt a few times ends up with several stacked listeners all firing
  // on the same event.
  if (!canvas.dataset.contextLostBound) {
    canvas.dataset.contextLostBound = '1';
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      // A tray restore can cause the underlying GPU surface to get torn
      // down more than once in quick succession while the OS is still
      // settling the window into place — a single one-shot rebuild right
      // after unhide isn't always the last time it happens, which is why
      // the model could come back briefly and then go blank again. So
      // instead of only reinitializing from the tray-restore hook, any
      // loss of this canvas's context — whenever it happens — schedules
      // its own rebuild directly.
      scheduleMiniPreviewRecover();
    }, false);
  }

  skinMiniPreviewInstance = new Render({
    canvas: canvas,
    width: w,
    height: h,
    fov: 40,
    zoom: 0.78,
    preserveDrawingBuffer: true,
    enableControls: false,
    enableRotation: false,
    allowZoom: false,
    enableFXAA: true,
    animation: anim,
  });

  // Explicitly ensure OrbitControls cannot be interacted with
  if (skinMiniPreviewInstance.controls) {
    skinMiniPreviewInstance.controls.enabled = false;
    skinMiniPreviewInstance.controls.enableRotate = false;
    skinMiniPreviewInstance.controls.enableZoom = false;
    skinMiniPreviewInstance.controls.enablePan = false;
  }

  // Set facing angle and center character with ample margin in all directions
  if (skinMiniPreviewInstance.playerObject) {
    skinMiniPreviewInstance.playerObject.rotation.y = getFacingYaw(currentSkinFacing);
  }
  if (skinMiniPreviewInstance.playerWrapper) {
    skinMiniPreviewInstance.playerWrapper.position.y = -1.5;
  }

  // The standee itself is no longer clickable — use the dedicated
  // "3D Skin Settings" button next to the account button instead.
  const skinSettingsBtn = document.getElementById('btn-open-skin-settings');
  if (skinSettingsBtn && !skinSettingsBtn.dataset.bound) {
    skinSettingsBtn.dataset.bound = '1';
    skinSettingsBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openSkinViewerModal();
    });
  }

  bindSkinMiniPreviewDrag(wrap);

  // Clicking the 3D player model itself opens the Dressing Room.
  if (wrap && !wrap.dataset.dressingBound) {
    wrap.dataset.dressingBound = '1';
    wrap.addEventListener('click', (e) => {
      e.preventDefault();
      openDressingRoomModal();
    });
  }

  // ResizeObserver for dynamic layout changes
  if (typeof ResizeObserver !== 'undefined') {
    skinMiniPreviewResizeObserver = new ResizeObserver(() => {
      resizeSkinMiniPreview();
    });
    skinMiniPreviewResizeObserver.observe(wrap);
  }

  updateSkinMiniPreview();
}

// Brings the 3D player model (the "standee" preview in the Instances
// view's player card) back — the exact one-liner `closeDressingRoomModal`
// uses to make the model reappear once the Dressing Room overlay closes.
// Pulled out into its own function so the tray-restore path below can
// reuse this same "make the player appear" logic instead of duplicating
// (or diverging from) it.
function showSkinMiniPreview() {
  if (skinMiniPreviewInstance) {
    skinMiniPreviewInstance.renderPaused = false;
    try { skinMiniPreviewInstance.render(); } catch (e) {}
  } else {
    initSkinMiniPreview();
  }
}

// Called when the Rust side tells us the main window was just restored
// from the system tray (or re-focused after single-instance re-launch).
function resumeSkinViewersAfterShow() {
  setTimeout(() => {
    if (skinMiniPreviewInstance) {
      const ctx = skinMiniPreviewInstance.renderer?.getContext?.();
      if (ctx && ctx.isContextLost && ctx.isContextLost()) {
        reinitSkinMiniPreview(true);
      } else {
        showSkinMiniPreview();
      }
    } else {
      initSkinMiniPreview();
    }
    BG.requestRedraw();
  }, 60);
}

// Debounced entry point for rebuilding the standee preview after its WebGL
// context is lost. Used both by the canvas's own 'webglcontextlost'
// listener (context can die at any point, not just around a tray restore)
// and by the tray-restore flow below. Debounced because a single restore
// can sometimes fire the loss event more than once in quick succession as
// the OS finishes settling the window — without this, that could kick off
// several overlapping rebuilds instead of one clean one.
let miniPreviewRecoverTimer = null;
function scheduleMiniPreviewRecover(delay = 300) {
  if (miniPreviewRecoverTimer) clearTimeout(miniPreviewRecoverTimer);
  miniPreviewRecoverTimer = setTimeout(() => {
    miniPreviewRecoverTimer = null;
    reinitSkinMiniPreview();
  }, delay);
}

// Swaps the standee's <canvas> element for a brand-new one with the same
// id — a true "unload" rather than just discarding the Render instance
// while reusing the same canvas/context. A cloned-and-replaced node has no
// history: no stuck context-lost flag, no listeners carried over from a
// context that half-recovered, nothing. Used for the tray-restore path,
// where "just recreate the Render object" alone wasn't enough to stop the
// model from going blank again shortly after coming back.
function hardResetSkinMiniPreviewCanvas() {
  const oldCanvas = document.getElementById('skin-mini-preview-canvas');
  if (!oldCanvas || !oldCanvas.parentNode) return;
  const freshCanvas = document.createElement('canvas');
  freshCanvas.id = 'skin-mini-preview-canvas';
  oldCanvas.parentNode.replaceChild(freshCanvas, oldCanvas);
}

// Hard fallback for `resumeSkinViewersAfterShow`: fully destroys and
// rebuilds the standee preview's renderer. Only reached if the WebGL
// context is still lost a couple of frames after the window comes back —
// i.e. it's not going to recover on its own.
// `hardReset` additionally throws away the <canvas> element itself (see
// `hardResetSkinMiniPreviewCanvas` above) instead of just recreating the
// Render object on the same node — used after a tray restore, where a
// same-canvas rebuild was observed to work for a moment and then go blank
// again.
function reinitSkinMiniPreview(hardReset = false) {
  const savedSkin = currentSkinSource;
  const savedModel = currentSkinModelType;
  try { skinMiniPreviewInstance?.dispose?.(); } catch (e) {}
  skinMiniPreviewInstance = null;
  if (skinMiniPreviewResizeObserver) {
    try { skinMiniPreviewResizeObserver.disconnect(); } catch (e) {}
    skinMiniPreviewResizeObserver = null;
  }
  if (hardReset) hardResetSkinMiniPreviewCanvas();
  initSkinMiniPreview().then(() => {
    if (savedSkin) loadSkinIntoViewer(savedSkin, savedModel);
  }).catch(() => {});
}

let skinMiniPreviewResizeRaf = null;
function resizeSkinMiniPreview() {
  if (!skinMiniPreviewInstance) return;
  if (skinMiniPreviewResizeRaf) cancelAnimationFrame(skinMiniPreviewResizeRaf);
  skinMiniPreviewResizeRaf = requestAnimationFrame(() => {
    const wrap = document.getElementById('skin-mini-preview-wrap');
    if (!wrap) return;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w > 0 && h > 0 && skinMiniPreviewInstance) {
      skinMiniPreviewInstance.setSize(w, h);
    }
  });
}

async function loadEquippedCapeOnStandee(equipType) {
  // Capes/elytra are intentionally never shown on the 3D player model
  // preview — always keep the standee's back equipment cleared regardless
  // of what equip type was requested.
  if (!skinMiniPreviewInstance) return;
  try {
    await skinMiniPreviewInstance.loadCape(null);
  } catch (e) {}
}

async function updateSkinMiniPreview() {
  if (!skinMiniPreviewInstance) {
    initSkinMiniPreview();
    return;
  }
  const run = ++skinPreviewRun;
  try {
    const accounts = await api.getAccounts().catch(() => []);
    if (run !== skinPreviewRun) return;
    const active = accounts.find(a => a.is_active);

    // Load active account's individual skin settings
    loadSkinSettingsForAccount(active);

    const isOffline = !active || active.account_type === 'offline' || !active.mc_uuid;
    const isElyby = active && active.account_type === 'elyby';

    const useUnknownSkin = Boolean(currentSkinAnonSkin);
    const useUnknownTag = Boolean(currentSkinAnonTag);

    // Skin resolution:
    // 1) If anonymous skin is on -> unknownSkin placeholder
    // 2) If account has an equipped custom skin -> load local file via convertFileSrc
    // 3) Else if Ely.by account -> read the live texture straight from Ely.by
    // 4) Else if Microsoft account -> mineskin.eu/skin/{username}
    // 5) Fallback -> defaultOfflineSkin
    let skinUrl = unknownSkin;
    let elybyModel = null;
    if (!useUnknownSkin) {
      if (isElyby && active.username) {
        // Always the live Ely.by skin, never a stale locally equipped one.
        try {
          // Not downloaded yet: don't leave the previous account's skin up.
          if (!elybySkinCache.has(active.username)) {
            skinMiniPreviewInstance.loadSkin(defaultOfflineSkin, { model: 'auto-detect' })?.catch?.(() => {});
          }
          const skin = await loadElybySkin(active.username);
          skinUrl = skin.data_url;
          elybyModel = skin.model;
        } catch (elybyErr) {
          console.warn('Could not load Ely.by skin, falling back:', elybyErr);
          skinUrl = defaultOfflineSkin;
        }
      } else if (currentSkinEquippedPath) {
        skinUrl = skinFileUrl(currentSkinEquippedPath);
      } else if (active && active.username && !isOffline) {
        skinUrl = `https://mineskin.eu/skin/${encodeURIComponent(active.username)}`;
      } else if (active && active.username) {
        skinUrl = `https://mineskin.eu/skin/${encodeURIComponent(active.username)}`;
      } else {
        skinUrl = defaultOfflineSkin;
      }
    } else {
      skinUrl = unknownSkin;
    }

    if (run !== skinPreviewRun) return; // the account changed while loading

    // Nametag resolution: Check anonymous setting
    let displayName = 'Unknown';
    if (useUnknownTag) {
      displayName = 'Unknown';
    } else if (active && active.username) {
      displayName = active.username;
    } else {
      displayName = 'Unknown';
    }

    // Cleanly replace floating compact Minecraft-font NameTag
    try {
      if (skinMiniPreviewInstance.nameTag && skinMiniPreviewInstance.nameTag.parent) {
        skinMiniPreviewInstance.nameTag.parent.remove(skinMiniPreviewInstance.nameTag);
      }
    } catch (_) {}

    skinMiniPreviewInstance.nameTagName = displayName;
    skinMiniPreviewInstance.nameTag = new NameTagObject(displayName, {
      font: '28px Minecraft, monospace',
      textStyle: '#ffffff',
      backgroundStyle: 'rgba(0, 0, 0, 0.65)',
      margin: [4, 8, 4, 8],
      height: 2.5,
      repaintAfterLoaded: true,
    });
    // A failed font load must not surface as an unhandled rejection.
    skinMiniPreviewInstance.nameTag?.painted?.catch(() => {});
    if (skinMiniPreviewInstance.nameTag) {
      skinMiniPreviewInstance.nameTag.position.y = 19.5;
    }

    // Force load skin
    currentMiniPreviewSkinUrl = skinUrl;
    try {
      const chosenModel = !useUnknownSkin && !isElyby && currentSkinEquippedPath ? getSkinModel(currentSkinEquippedId) : null;
      await skinMiniPreviewInstance.loadSkin(skinUrl, { model: elybyModel || chosenModel || 'auto-detect' });
      // Auto cache account skin texture if remote (Ely.by is already
      // cached above as part of resolving skinUrl, so skip it here).
      if (!useUnknownSkin && !isElyby) {
        syncRemoteSkin(active).then((changed) => { if (changed) updateSkinMiniPreview(); });
      }
    } catch (skinErr) {
      console.warn('Could not load skin, falling back to default:', skinErr);
      await skinMiniPreviewInstance.loadSkin(defaultOfflineSkin, { model: 'auto-detect' });
    }

    if (skinMiniPreviewInstance.playerWrapper) {
      skinMiniPreviewInstance.playerWrapper.position.y = -1.5;
    }

    // Always ensure animation is synced to active account's setting.
    // NOTE: assigning a new animation resets the player object's pose
    // (including rotation), so facing must be (re)applied *after* this —
    // setting it before was the reason Facing kept snapping back to
    // "Camera" whenever the preview reloaded (e.g. after hitting Apply).
    const anim = createSkinAnimation(currentSkinAnimName);
    if (anim) anim.speed = currentSkinSpeed;
    skinMiniPreviewInstance.animation = anim;
    // Don't animate the hidden standee behind the open Dressing Room.
    skinMiniPreviewInstance.renderPaused = !!isDressingRoomOpen();

    // Load equipped cape onto mini preview (uses cached capes)
    try {
      if (!useUnknownSkin && !isOffline && active && active.mc_uuid) {
        fetchCapesForActiveAccount(false).then(cached => {
          const capes = cached.capes || [];
          const activeCape = capes.find(c => c.state === 'ACTIVE');
          if (activeCape && activeCape.url) {
            skinMiniPreviewInstance.loadCape(activeCape.url, { backEquipment: currentSkinEquipType }).catch(() => {});
          } else {
            skinMiniPreviewInstance.resetCape();
          }
        }).catch(() => {
          skinMiniPreviewInstance.resetCape();
        });
      } else {
        await skinMiniPreviewInstance.loadCape(null);
      }
    } catch (_) {}

    // Apply facing last, once skin/animation/cape are all settled, so
    // nothing downstream can reset the pose out from under it.
    if (skinMiniPreviewInstance.playerObject) {
      skinMiniPreviewInstance.playerObject.rotation.y = getFacingYaw(currentSkinFacing);
    }
  } catch (err) {
    console.warn('Could not update mini skin preview:', err);
  }
}

let draggedInstanceId = null;
let instanceListDelegationBound = false;

function initInstanceListDelegation() {
  if (instanceListDelegationBound) return;
  const list = document.getElementById('instance-list');
  if (!list) return;
  instanceListDelegationBound = true;

  // Single delegated click handler for all cards and action buttons
  list.addEventListener('click', (ev) => {
    const card = ev.target.closest('.instance-card');
    if (!card) return;
    const versionId = card.dataset.versionId;
    if (!versionId) return;

    const inst = instancesCache.find(i => i.version_id === versionId) || { version_id: versionId, name: versionId };

    // Troubleshoot button clicked
    const troubleshootBtn = ev.target.closest('.inst-troubleshoot-btn');
    if (troubleshootBtn) {
      ev.stopPropagation();
      showInstanceTroubleshootWindow(inst);
      return;
    }

    // Favorite / Pin button clicked
    const favoriteBtn = ev.target.closest('.inst-favorite-btn');
    if (favoriteBtn) {
      ev.stopPropagation();
      const currentlyFav = getFavoriteInstance() === versionId;
      setFavoriteInstance(currentlyFav ? null : versionId);
      renderInstanceList();
      showToast(currentlyFav
        ? `"${inst.name || versionId}" unpinned`
        : `"${inst.name || versionId}" pinned to top`, 'success');
      return;
    }

    // Hide button clicked
    const hideBtn = ev.target.closest('.inst-hide-btn');
    if (hideBtn) {
      ev.stopPropagation();
      const instName = inst.name || versionId;
      const doHide = async () => {
        try {
          await api.hideInstance(versionId);
          if (getFavoriteInstance() === versionId) setFavoriteInstance(null);
          await refreshInstances();
          if (selectedInstanceId === versionId) {
            selectInstance(pickFallbackInstance());
          }
          renderInstanceList();
          renderHiddenInstancesSettings();
          showToast(`"${instName}" hidden — unhide it anytime in Settings (⚙) → Performance & Advanced → Hidden Instances`, 'success');
        } catch (e) {
          showToast('Failed to hide instance: ' + e, 'error');
        }
      };

      if (settings && settings.confirm_destructive_actions === false) {
        doHide();
      } else {
        showInstanceConfirmModal({
          type: 'hide',
          title: 'Hide Instance',
          message: `Hide "${instName}" from your instances list? You can unhide and manage it anytime in Settings (⚙) → Performance & Advanced → Hidden Instances.`,
          confirmText: 'Hide Instance',
          isDanger: false,
          onConfirm: doHide
        });
      }
      return;
    }

    // Card selected
    if (selectedInstanceId === versionId) return;
    selectInstance(versionId);
  });

  // Delegated drag-and-drop
  list.addEventListener('dragstart', (ev) => {
    const card = ev.target.closest('.instance-card');
    if (!card || card.dataset.pinned === 'true') return;
    draggedInstanceId = card.dataset.versionId;
    card.classList.add('dragging');
    ev.dataTransfer.effectAllowed = 'move';
    try { ev.dataTransfer.setData('text/plain', draggedInstanceId); } catch (e) { /* ignore */ }
  });

  list.addEventListener('dragend', () => {
    draggedInstanceId = null;
    list.querySelectorAll('.instance-card.dragging, .instance-card.drag-over').forEach(el => {
      el.classList.remove('dragging', 'drag-over', 'drag-over-below');
    });
  });

  list.addEventListener('dragover', (ev) => {
    if (!draggedInstanceId) return;
    const card = ev.target.closest('.instance-card');
    if (!card || card.dataset.versionId === draggedInstanceId) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    const rect = card.getBoundingClientRect();
    const before = (ev.clientY - rect.top) < rect.height / 2;
    list.querySelectorAll('.instance-card.drag-over').forEach(el => el.classList.remove('drag-over', 'drag-over-below'));
    card.classList.add('drag-over');
    card.classList.toggle('drag-over-below', !before);
  });

  list.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const card = ev.target.closest('.instance-card');
    list.querySelectorAll('.instance-card.drag-over').forEach(el => el.classList.remove('drag-over', 'drag-over-below'));
    if (!card || !draggedInstanceId || card.dataset.versionId === draggedInstanceId) return;

    const rect = card.getBoundingClientRect();
    const before = (ev.clientY - rect.top) < rect.height / 2;
    const draggedCard = list.querySelector(`.instance-card[data-version-id="${CSS.escape(draggedInstanceId)}"]`);
    if (!draggedCard) return;

    if (before) {
      list.insertBefore(draggedCard, card);
    } else {
      list.insertBefore(draggedCard, card.nextSibling);
    }
    saveInstanceOrderFromDOM();
    renderInstanceList();
  });
}

function renderInstanceList() {
  const list = document.getElementById('instance-list');
  if (!list) return;
  initInstanceListDelegation();

  const instances = getVisibleInstances();
  if (instances.length === 0) {
    list.innerHTML = `<div class="empty-state"><span class="empty-icon">${ICON_EMPTY_BOX_SVG}</span><span>No instances yet</span></div>`;
    return;
  }

  const favId = getFavoriteInstance();
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    const card = document.createElement('div');
    const isFav = inst.version_id === favId;
    card.className = 'instance-card card-appear'
      + (inst.version_id === selectedInstanceId ? ' selected' : '')
      + (isFav ? ' favorited' : '');
    const delayMs = Math.min(i * 24, 180);
    card.style.setProperty('--card-stagger-delay', `${delayMs}ms`);
    card.addEventListener('animationend', () => {
      card.classList.remove('card-appear');
      card.style.removeProperty('--card-stagger-delay');
    }, { once: true });
    card.dataset.versionId = inst.version_id;
    card.dataset.pinned = isFav ? 'true' : 'false';
    card.draggable = !isFav;

    const loaderStr = loaderLabel(inst.loader);
    card.innerHTML = `
      <div class="inst-icon"><img src="${instanceIconSrc(inst, true)}" ${instanceIconErrAttr(inst.loader)} alt="${loaderStr}" draggable="false" loading="lazy" /></div>
      <div class="inst-body">
        <div class="inst-header">
          <div class="inst-name">${inst.name || inst.version_id}${inst.missing_jar ? ' <span class="sv-warn">⚠</span>' : ''}</div>
          <div class="inst-actions">
            <button type="button" class="inst-hide-btn" title="Hide" aria-label="Hide ${inst.name || inst.version_id}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                <circle cx="12" cy="12" r="3"></circle>
              </svg>
            </button>
            <button type="button" class="inst-troubleshoot-btn" title="Troubleshoot" aria-label="Troubleshoot ${inst.name || inst.version_id}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L2 19v3h3l7.3-7.3a4 4 0 0 0 5.4-5.4l-2.8 2.8-2-2 2.8-2.8z"></path>
              </svg>
            </button>
            <button type="button" class="inst-favorite-btn${isFav ? ' active' : ''}" title="${isFav ? 'Unfavorite' : 'Favorite'}" aria-label="${isFav ? 'Unfavorite' : 'Favorite'} ${inst.name || inst.version_id}">
              <svg viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
              </svg>
            </button>
          </div>
        </div>
        <div class="inst-version">${inst.minecraft_version || inst.version_id}  •  ${loaderStr}</div>
      </div>
    `;
    fragment.appendChild(card);
  }

  list.replaceChildren(fragment);
  enableCardCulling(list, '.instance-card', { root: list });
}


function formatPlaytime(totalSecondsInput) {
  let totalSeconds = Math.max(0, Math.floor(totalSecondsInput || 0));
  const MINUTE = 60, HOUR = 3600, DAY = 86400, MONTH = 30 * DAY;
  const months = Math.floor(totalSeconds / MONTH); totalSeconds -= months * MONTH;
  const days = Math.floor(totalSeconds / DAY); totalSeconds -= days * DAY;
  const hours = Math.floor(totalSeconds / HOUR); totalSeconds -= hours * HOUR;
  const minutes = Math.floor(totalSeconds / MINUTE); totalSeconds -= minutes * MINUTE;
  const seconds = totalSeconds;
  const parts = [];
  if (months) parts.push(`${months}mo`);
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  // Always show seconds unless there's already a coarser unit and it'd
  // just be visual noise on an otherwise-long duration.
  if (seconds || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(' ');
}

// Compact single-unit label for chart axis gridlines — "2h", "45m", "3d" —
// deliberately terser than formatPlaytime() (which lists every unit) since
// this has to fit next to a thin horizontal line without crowding it.
function formatPlaytimeAxis(totalSeconds) {
  const s = Math.max(0, Math.round(totalSeconds || 0));
  if (s >= 86400) return `${Math.round(s / 86400)}d`;
  if (s >= 3600) {
    const h = s / 3600;
    return `${h % 1 === 0 ? h : h.toFixed(1)}h`;
  }
  if (s >= 60) return `${Math.round(s / 60)}m`;
  return `${s}s`;
}

// Human-friendly "Last Played" label: relative for anything recent, a plain
// date once it's more than a week ago. `iso` is the RFC 3339 timestamp
// stored in `last_played_at` (set the moment Play is pressed).
function formatLastPlayed(iso) {
  if (!iso) return 'Never';
  const then = new Date(iso).getTime();
  if (isNaN(then)) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) { const m = Math.floor(diffSec / 60); return `${m} minute${m === 1 ? '' : 's'} ago`; }
  if (diffSec < 86400) { const h = Math.floor(diffSec / 3600); return `${h} hour${h === 1 ? '' : 's'} ago`; }
  const days = Math.floor(diffSec / 86400);
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Recomputes and displays the selected instance's Play Time, including —
// if it's currently running — live elapsed time for the in-progress
// session on top of its already-accumulated total (which only updates on
// disk once that session actually ends).
function updateSelectedInstancePlaytimeDisplay() {
  if (document.hidden) return;
  const playtimeEl = document.getElementById('info-playtime');
  if (!playtimeEl || !selectedInstanceId) return;
  const selLower = (selectedInstanceId || '').toLowerCase();
  const inst = getInstances().find(i => 
    i.version_id === selectedInstanceId || 
    (i.version_id && i.version_id.toLowerCase() === selLower) ||
    (i.name && i.name.toLowerCase() === selLower)
  );
  if (!inst) return;
  let seconds = inst.total_playtime_seconds || 0;
  const running = (runningInstancesCache || []).find(r => 
    (r.version_id === selectedInstanceId || (r.version_id && r.version_id.toLowerCase() === selLower)) && r.running
  );
  if (running && running.started_at) {
    // started_at is "YYYY-MM-DD HH:MM:SS" in the launcher's local time.
    const startedMs = new Date(running.started_at.replace(' ', 'T')).getTime();
    if (!isNaN(startedMs)) {
      seconds += Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
    }
  }
  playtimeEl.textContent = formatPlaytime(seconds) + (running ? ' (playing now)' : '');
}

// ── Play Time analytics panel ────────────────────────────────────────────
// Turns the selected instance's `playtime_history` ({ "YYYY-MM-DD": seconds })
// into ordered chart buckets for one of four ranges, then renders them as a
// small CSS bar chart with a couple of derived "fun facts" underneath.
let playtimeChartRange = 'week';

function ptDayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function buildPlaytimeBuckets(history, range) {
  const hist = history || {};
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (range === 'week' || range === 'month') {
    const days = range === 'week' ? 7 : 30;
    const buckets = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const key = ptDayKey(d);
      buckets.push({
        label: range === 'week' ? d.toLocaleDateString(undefined, { weekday: 'short' }) : String(d.getDate()),
        full: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }),
        seconds: hist[key] || 0,
        isToday: i === 0,
      });
    }
    return buckets;
  }

  if (range === 'year') {
    const buckets = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      let seconds = 0;
      for (const key in hist) {
        const kd = new Date(key + 'T00:00:00');
        if (kd.getFullYear() === d.getFullYear() && kd.getMonth() === d.getMonth()) seconds += hist[key];
      }
      buckets.push({
        label: d.toLocaleDateString(undefined, { month: 'short' }),
        full: d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
        seconds,
        isToday: i === 0,
      });
    }
    return buckets;
  }

  // "All time" needs at least one instant to anchor on when there's no
  // history yet — fall back to the year view's last-12-months skeleton so
  // the chart always has real calendar labels, even before any data exists.
  if (Object.keys(hist).length === 0) return buildPlaytimeBuckets(hist, 'year');

  const years = {};
  for (const key in hist) years[key.slice(0, 4)] = (years[key.slice(0, 4)] || 0) + hist[key];
  const sortedYears = Object.keys(years).sort();
  if (sortedYears.length <= 1) return buildPlaytimeBuckets(history, 'year');
  return sortedYears.map(y => ({ label: y, full: y, seconds: years[y], isToday: false }));
}

// Tracks the instance-list "shape" (version ids, joined) a global mod count
// was last computed for, so switching the selected instance doesn't
// re-trigger a full re-scan of every instance's mods folder, but installing/
// removing an instance does.
let playtimeGlobalModsCountFor = null;
// Same shape-key caching as Mods Installed, but tracked separately since
// this one is also force-invalidated whenever a play session ends (see
// `api.onRunningInstancesChanged` below) — advancements can rack up
// mid-session in a way mod counts never do, so "the instance list hasn't
// changed" isn't a good enough reason to skip a recount here.
let playtimeGlobalAdvancementsCountFor = null;
// Game Advancements should only ever go up — a rescan finding fewer
// completed advancements than we've already seen almost always means the
// scan caught an instance mid-write, ran against an empty/just-refreshed
// instance list, or hit a directory that's temporarily unreadable, not
// that advancements were actually lost. This tracks the highest count
// we've ever confirmed (from stats.json on load, a live game-advancement
// tick, or a rescan) so nothing downstream is ever allowed to display or
// persist a lower number.
let advancementsFloor = 0;

// Left-side "Global Stats" list — deliberately independent of whichever
// instance is selected on the right; these four are summed across every
// installed instance. Total Launches and Total Play Time are free reads off
// data already in `instancesCache`; Mods Installed and Game Advancements
// each need one call per instance (listing the mods folder / scanning
// saves for completed advancements), so they're fetched once and cached
// until there's a real reason to recount.
//
// The panel is also mirrored to `<Zero Launcher folder>/stats.json` (see
// `api.loadGlobalStats`/`api.saveGlobalStats`) purely as a last-known-value
// cache: Total Launches/Total Play Time already live safely on each
// instance's own persisted record and Mods Installed/Game Advancements are
// always freshly rescanned from disk, so nothing here is the source of
// truth — but without the cache the panel visibly blanks out to "—"/"…"
// for a moment right after every launcher restart while those rescans are
// still in flight, which reads as the stats having been lost.
let globalStatsPersistedLoadAttempted = false;
function loadPersistedGlobalStatsOnce() {
  if (globalStatsPersistedLoadAttempted || !api.loadGlobalStats) return;
  globalStatsPersistedLoadAttempted = true;
  api.loadGlobalStats().then(stats => {
    if (!stats) return;
    const launchesEl = document.getElementById('playtime-stat-launches');
    const modsEl = document.getElementById('playtime-stat-mods');
    const totalEl = document.getElementById('playtime-stat-total');
    const advEl = document.getElementById('playtime-stat-advancements');
    const isPlaceholder = (el) => el && (el.textContent === '—' || el.textContent === '' || el.textContent === '…');
    // Only ever fills in a stat that hasn't already been given a real
    // value yet — this is a placeholder for the moment between startup
    // and the real recount finishing, never a replacement for it.
    if (isPlaceholder(launchesEl)) launchesEl.textContent = String(stats.total_launches || 0);
    if (isPlaceholder(totalEl)) {
      totalEl.textContent = stats.total_playtime_seconds > 0 ? formatPlaytime(stats.total_playtime_seconds) : '0s';
    }
    if (isPlaceholder(modsEl)) modsEl.textContent = String(stats.mods_installed || 0);
    advancementsFloor = Math.max(advancementsFloor, stats.game_advancements || 0);
    if (isPlaceholder(advEl)) advEl.textContent = String(advancementsFloor);
  }).catch(() => {});
}

// Writes the panel's current values out to stats.json. Skips saving while
// Mods Installed/Game Advancements are still mid-rescan (showing '…') so a
// transient placeholder never overwrites a good cached value with 0.
function persistGlobalStats() {
  if (!api.saveGlobalStats) return;
  const modsEl = document.getElementById('playtime-stat-mods');
  const advEl = document.getElementById('playtime-stat-advancements');
  if ((modsEl && modsEl.textContent === '…') || (advEl && advEl.textContent === '…')) return;
  const parseCount = (id) => {
    const el = document.getElementById(id);
    const n = el ? parseInt(el.textContent, 10) : NaN;
    return Number.isNaN(n) ? null : n;
  };
  const launches = parseCount('playtime-stat-launches');
  const mods = parseCount('playtime-stat-mods');
  const advancements = parseCount('playtime-stat-advancements');
  if (launches === null && mods === null && advancements === null) return;
  const instances = getInstances();
  if (!instances || instances.length === 0) return;
  const totalSeconds = instances.reduce((s, i) => s + (i.total_playtime_seconds || 0), 0);
  api.saveGlobalStats({
    total_launches: launches ?? 0,
    total_playtime_seconds: totalSeconds,
    mods_installed: mods ?? 0,
    game_advancements: advancements ?? 0,
  }).catch(() => {});
}

function renderGlobalPlaytimeStats() {
  loadPersistedGlobalStatsOnce();
  const launchesEl = document.getElementById('playtime-stat-launches');
  const modsEl = document.getElementById('playtime-stat-mods');
  const totalEl = document.getElementById('playtime-stat-total');
  const advEl = document.getElementById('playtime-stat-advancements');
  const all = getInstances();

  if (launchesEl) {
    const totalLaunches = all.reduce((s, i) => s + (i.launch_count || 0), 0);
    launchesEl.textContent = String(totalLaunches);
  }
  if (totalEl) {
    const totalSeconds = all.reduce((s, i) => s + (i.total_playtime_seconds || 0), 0);
    totalEl.textContent = totalSeconds > 0 ? formatPlaytime(totalSeconds) : '0s';
  }
  if (modsEl) {
    const shapeKey = all.map(i => i.version_id).sort().join(',');
    if (all.length === 0) {
      modsEl.textContent = '0';
      playtimeGlobalModsCountFor = shapeKey;
      persistGlobalStats();
    } else if (playtimeGlobalModsCountFor !== shapeKey) {
      playtimeGlobalModsCountFor = shapeKey;
      modsEl.textContent = '…';
      Promise.all(all.map(i => api.listMods(i.directory).catch(() => [])))
        .then(lists => {
          // Only apply if the instance list hasn't changed shape again
          // while these were in flight.
          if (playtimeGlobalModsCountFor === shapeKey) {
            const total = lists.reduce((s, mods) => s + (mods || []).length, 0);
            modsEl.textContent = String(total);
            persistGlobalStats();
          }
        })
        .catch(() => {
          if (playtimeGlobalModsCountFor === shapeKey) modsEl.textContent = '—';
        });
    }
  }
  if (advEl) {
    // Includes the running-instances-changed generation counter (bumped
    // any time a session finishes — see below) so a session ending forces
    // a recount even though the instance list itself didn't change shape.
    const shapeKey = all.map(i => i.version_id).sort().join(',') + '|' + playtimeAdvancementsGeneration;
    if (all.length === 0) {
      // No instances currently loaded — this fires both for a genuinely
      // empty launcher AND for the brief window before refreshInstances()
      // has resolved, and those two cases are indistinguishable here. Never
      // trust it enough to drop a known-higher count to 0: show/persist the
      // floor instead, which is '0' for a truly fresh install anyway.
      advEl.textContent = String(advancementsFloor);
      playtimeGlobalAdvancementsCountFor = shapeKey;
      persistGlobalStats();
    } else if (playtimeGlobalAdvancementsCountFor !== shapeKey) {
      playtimeGlobalAdvancementsCountFor = shapeKey;
      advEl.textContent = '…';
      Promise.all(all.map(i => api.countAdvancements(i.directory).catch(() => 0)))
        .then(counts => {
          if (playtimeGlobalAdvancementsCountFor === shapeKey) {
            const total = counts.reduce((s, c) => s + (c || 0), 0);
            advancementsFloor = Math.max(advancementsFloor, total);
            advEl.textContent = String(advancementsFloor);
            persistGlobalStats();
          }
        })
        .catch(() => {
          if (playtimeGlobalAdvancementsCountFor === shapeKey) advEl.textContent = '—';
        });
    }
  }
}

// Bumped every time a play session ends (the pid watcher/process-exit path
// that's already tracking playtime for us), so the Game Advancements stat
// gets recounted after every session instead of only when instances are
// installed/removed.
let playtimeAdvancementsGeneration = 0;

function renderPlaytimeChart() {
  const chartEl = document.getElementById('playtime-chart');
  const totalEl = document.getElementById('playtime-range-total');
  const streakEl = document.getElementById('playtime-streak');
  const bestDayEl = document.getElementById('playtime-best-day');
  const avgEl = document.getElementById('playtime-daily-avg');
  if (!chartEl) return;

  renderGlobalPlaytimeStats();

  const inst = getInstances().find(i => i.version_id === selectedInstanceId);
  const history = inst ? (inst.playtime_history || {}) : {};
  const hasAnyData = Object.keys(history).some(k => history[k] > 0);

  // Always build real, dated buckets — even with zero seconds everywhere —
  // so the chart shows an actual calendar grid (this week's day names, this
  // year's months, etc.) instead of just going blank when there's no data.
  const buckets = buildPlaytimeBuckets(history, playtimeChartRange);
  const rangeTotal = buckets.reduce((s, b) => s + b.seconds, 0);

  if (totalEl) totalEl.textContent = hasAnyData ? `${formatPlaytime(rangeTotal)} in range` : 'Nothing played yet';

  // Current streak: consecutive played days ending today (or yesterday, so
  // a streak doesn't reset to zero the moment you haven't opened it yet
  // today).
  if (streakEl) {
    if (!hasAnyData) {
      streakEl.textContent = '0 days';
    } else {
      let streak = 0;
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      if (!history[ptDayKey(d)]) d.setDate(d.getDate() - 1);
      while (history[ptDayKey(d)]) {
        streak++;
        d.setDate(d.getDate() - 1);
      }
      streakEl.textContent = streak > 0 ? `${streak} day${streak === 1 ? '' : 's'}` : '0 days';
    }
  }

  // Best single day across the instance's whole history (not just the
  // selected range) — a nice constant to compare the current range against.
  if (bestDayEl) {
    if (!hasAnyData) {
      bestDayEl.textContent = 'None yet';
    } else {
      const bestSecs = Math.max(0, ...Object.values(history));
      bestDayEl.textContent = bestSecs > 0 ? formatPlaytime(bestSecs) : 'None yet';
    }
  }

  // Average per *active* day in the selected range, so a chart with a lot
  // of zero days doesn't make the average look artificially tiny.
  if (avgEl) {
    const activeDays = buckets.filter(b => b.seconds > 0).length;
    avgEl.textContent = activeDays > 0 ? formatPlaytime(rangeTotal / activeDays) : '—';
  }

  // Render the bar grid unconditionally — real dated columns with empty
  // (near-zero) tracks when a bucket has no play time — then, only if the
  // *whole* instance has never been played, lay a small hint over the top
  // instead of hiding the chart.
  // Round the axis ceiling up to a "nice" number of hours/minutes so the
  // gridlines read as real time markers instead of an arbitrary fraction of
  // whatever the tallest bar happens to be — this is most of what made the
  // chart feel like empty air with one bar floating in it.
  const rawMax = Math.max(...buckets.map(b => b.seconds), 1);
  const niceSteps = [300, 600, 900, 1800, 3600, 2 * 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600, 2 * 86400, 5 * 86400, 10 * 86400, 30 * 86400];
  let axisMax = niceSteps.find(s => s * 4 >= rawMax) || rawMax * 1.2;
  axisMax = Math.max(axisMax, rawMax * 1.05, 60);
  const maxSeconds = axisMax;
  const n = buckets.length;
  // Thin out labels once there'd be too many to read (month/all-time views).
  const labelEvery = n <= 12 ? 1 : Math.ceil(n / 10);

  const wrap = document.createElement('div');
  wrap.className = 'playtime-chart-inner';

  // Horizontal gridlines with time labels (0%, 25%, 50%, 75%, 100% of the
  // "nice" axis max) — gives the chart a real sense of scale instead of a
  // few bars floating in a mostly-empty box.
  const grid = document.createElement('div');
  grid.className = 'playtime-grid';
  [1, 0.75, 0.5, 0.25, 0].forEach(frac => {
    const line = document.createElement('div');
    line.className = 'playtime-grid-line' + (frac === 0 ? ' baseline' : '');
    const label = document.createElement('span');
    label.className = 'playtime-grid-label';
    label.textContent = frac === 0 ? '0m' : formatPlaytimeAxis(maxSeconds * frac);
    line.appendChild(label);
    grid.appendChild(line);
  });
  wrap.appendChild(grid);

  const bars = document.createElement('div');
  bars.className = 'playtime-bars';
  buckets.forEach((b, i) => {
    const col = document.createElement('div');
    col.className = 'playtime-bar-col' + (b.isToday ? ' today' : '');
    col.title = `${b.full}: ${b.seconds > 0 ? formatPlaytime(b.seconds) : 'No play time'}`;

    const track = document.createElement('div');
    track.className = 'playtime-bar-track';
    const fill = document.createElement('div');
    fill.className = 'playtime-bar-fill' + (b.seconds > 0 ? '' : ' empty');
    // A hairline-height "stub" for empty days keeps every column visible
    // as part of the grid, rather than disappearing entirely.
    const pct = b.seconds > 0 ? Math.max(4, (b.seconds / maxSeconds) * 100) : 16;
    fill.style.height = pct + '%';
    track.appendChild(fill);
    col.appendChild(track);

    const label = document.createElement('span');
    label.className = 'playtime-bar-label';
    label.textContent = (i % labelEvery === 0) ? b.label : '';
    col.appendChild(label);

    bars.appendChild(col);
  });
  wrap.appendChild(bars);

  if (!hasAnyData) {
    const hint = document.createElement('div');
    hint.className = 'playtime-empty-hint';
    hint.innerHTML = '<span class="hero-empty-label">No play sessions yet — hit ▶ Play to start tracking</span>';
    wrap.appendChild(hint);
  }

  chartEl.replaceChildren(wrap);
}

function initPlaytimeRangeButtons() {
  const buttons = document.querySelectorAll('.playtime-range-btn');
  buttons.forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('active')) return;
      buttons.forEach(b => { b.classList.remove('active'); b.setAttribute('aria-selected', 'false'); });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      playtimeChartRange = btn.dataset.range;
      renderPlaytimeChart();
    });
  });
}
initPlaytimeRangeButtons();

// ── "Make it smart" activity tracking ────────────────────────────────────
// Pings the backend at most once every few seconds while the user is doing
// anything in the launcher window (mouse movement, clicks, scrolling,
// typing). The launch flow reads this timestamp to decide whether the
// window has actually gone idle before closing it — see Settings →
// Window Behavior → "Close launcher when game starts" → "Make it smart",
// and `commands::minecraft::launch_minecraft` on the Rust side.
(function initActivityTracking() {
  const THROTTLE_MS = 1000;
  let lastSent = 0;
  const ping = () => {
    const now = Date.now();
    if (now - lastSent < THROTTLE_MS) return;
    lastSent = now;
    api.reportActivity().catch(() => {});
  };
  ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'].forEach(evt => {
    window.addEventListener(evt, ping, { passive: true, capture: true });
  });
  // Count as activity right away so a freshly opened launcher doesn't read
  // as having been idle since process start.
  ping();
})();

function updatePlayGearEnabled() {
  const gearBtn = document.getElementById('btn-play-options');
  const playBtn = document.getElementById('btn-play');
  if (gearBtn && playBtn) gearBtn.disabled = playBtn.disabled;
}

setInterval(updateSelectedInstancePlaytimeDisplay, 1000);

function selectInstance(id) {
  selectedInstanceId = id;

  // Update selected highlight in place without re-rendering or reloading DOM/images (fixes flicker)
  const list = document.getElementById('instance-list');
  if (list) {
    const cards = list.querySelectorAll('.instance-card');
    for (let i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('selected', cards[i].dataset.versionId === id);
    }
  }

  const inst = getInstances().find(i => i.version_id === id);
  const nameEl = document.getElementById('detail-name');
  const verEl = document.getElementById('detail-version');
  const gameVerEl = document.getElementById('info-game-version');
  const loaderEl = document.getElementById('info-loader');
  const dirEl = document.getElementById('info-dir');
  const playtimeEl = document.getElementById('info-playtime');
  const lastPlayedEl = document.getElementById('info-last-played');
  const playBtn = document.getElementById('btn-play');
  const iconEl = document.getElementById('detail-icon');

  if (!inst) {
    nameEl.textContent = 'No instance selected';
    verEl.textContent = '';
    if (gameVerEl) gameVerEl.textContent = '—';
    loaderEl.textContent = '—';
    dirEl.textContent = '—';
    if (playtimeEl) playtimeEl.textContent = '—';
    if (lastPlayedEl) lastPlayedEl.textContent = '—';
    playBtn.disabled = true;
    const shortcutBtn = document.getElementById('btn-create-shortcut');
    if (shortcutBtn) shortcutBtn.disabled = true;
    updatePlayGearEnabled();
    if (iconEl) iconEl.innerHTML = '';
    document.getElementById('play-status-text')?.classList.add('hidden');
    document.getElementById('play-status-panel')?.classList.add('hidden');
    renderPlaytimeChart();
    syncInstanceSelectionAcrossTabs().catch(() => {});
    return;
  }

  const loaderStr = (inst.loader && inst.loader !== 'vanilla') ? loaderLabel(inst.loader) : null;
  nameEl.textContent = (inst.name || inst.version_id) + (inst.missing_jar ? ' (will repair on launch)' : '');
  verEl.textContent = (inst.minecraft_version || inst.version_id) + (loaderStr ? '  •  ' + loaderStr : '');
  if (gameVerEl) gameVerEl.textContent = inst.minecraft_version || inst.version_id || '—';
  loaderEl.textContent = loaderStr || 'Vanilla';
  dirEl.textContent = formatDirectoryForDisplay(inst.directory || (settings ? settings.game_directory : '—'));
  if (lastPlayedEl) lastPlayedEl.textContent = formatLastPlayed(inst.last_played_at);
  updateSelectedInstancePlaytimeDisplay();
  renderPlaytimeChart();
  // Incomplete instances (missing client jar) stay launchable: the launch
  // pre-check downloads the missing jar before starting the game.
  playBtn.disabled = false;
  playBtn.title = inst.missing_jar ? 'Missing files will be downloaded when you launch' : '';
  const shortcutBtn = document.getElementById('btn-create-shortcut');
  if (shortcutBtn) shortcutBtn.disabled = false;
  // If a launch was in flight for a *different* instance, the launching flag
  // no longer applies to this newly-selected instance — clear it so the user
  // can immediately hit Play again.
  const launchingBtn = document.getElementById('btn-play');
  if (launchingBtn && launchingBtn.dataset.launching) {
    delete launchingBtn.dataset.launching;
    // Also reset button text from "LAUNCHING…" back to "▶ PLAY"
    updatePlayButtonRunningState();
  }
  updatePlayGearEnabled();
  document.getElementById('play-status-text')?.classList.add('hidden');
  document.getElementById('play-status-panel')?.classList.add('hidden');

  if (iconEl) {
    const newSrc = instanceIconSrc(inst, true);
    const existingImg = iconEl.querySelector('img');
    if (existingImg && existingImg.getAttribute('src') === newSrc) {
      // Icon already matches — do not replace DOM to prevent image flicker
    } else {
      iconEl.innerHTML = `<img src="${newSrc}" ${instanceIconErrAttr(inst.loader)} alt="${loaderLabel(inst.loader)}" draggable="false" />`;
    }
  }

  // Refresh mod-update data for whatever instance is now selected
  modUpdateInfo = modUpdateInfoByDir.get(modsCacheKey(inst, inst.directory || (settings ? settings.game_directory : ''))) || new Map();
  refreshUpdateButtonsOnVisibleCards();

  syncInstanceSelectionAcrossTabs()
    .catch(() => {})
    .then(() => checkSelectedInstanceForUpdates())
    .catch(e => console.error('Update check failed', e));
}

function getActiveTabId() {
  const active = document.querySelector('.pill-tab.active');
  return active ? active.dataset.tab : null;
}

function getModsTargetInstance() {
  const sel = document.getElementById('mods-instance-select');
  const selectedId = (sel && sel.value) ? sel.value : selectedInstanceId;
  return selectedId ? getInstances().find(i => i.version_id === selectedId) : null;
}

function getModsTargetDirectory() {
  const inst = getModsTargetInstance();
  if (inst && inst.directory && inst.directory.trim()) return inst.directory.trim();
  const dir = (settings && settings.game_directory) ? settings.game_directory.trim() : '';
  return dir || null;
}

function selectOptionIfAvailable(select, value) {
  if (!select || !value) return;
  const option = Array.from(select.options).find(o => o.value === value);
  if (option) select.value = value;
}

async function syncInstanceSelectionAcrossTabs() {
  await loadModInstances();
  if (typeof window.updateContentTypeAvailability === 'function') {
    window.updateContentTypeAvailability();
  }
  populateDiscoverInstanceSelect();
  if (getActiveTabId() === 'mods' && ['mod', 'resourcepack', 'shaderpack', 'screenshot', 'world', 'server'].includes(activeContentType)) {
    await loadMods();
  }
  if (getActiveTabId() === 'discover' && discoverState.loaded) {
    // Read the Discover tab's own dropdown back (rather than recomputing
    // from `selectedInstanceId` directly) now that it always follows the
    // main selection — keeps this in sync with whatever `initDiscover`'s
    // own change handler considers the current target.
    discoverState.syncedInstanceId = selectedInstanceId;
    applyInstanceFiltersToDiscover(currentDiscoverTargetInstance());
    performDiscoverSearch();
  }
  if (getActiveTabId() === 'presets' && presetsState.loaded) {
    presetsState.syncedInstanceId = selectedInstanceId;
    populatePresetsInstanceSelect();
    renderPresets();
  }
}

// Instance data deletion is only unsafe when inst.directory IS the
// .minecraft root itself (folder named ".minecraft") — wiping that would
// destroy every other instance's data. Any path inside !Instances/<name>
// or a custom subfolder is safe to delete.
function instanceDataDeletionIsUnsafe(inst) {
  if (!inst) return true;
  const ownDir = (inst.directory || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!ownDir) return true;
  // Extract the last path component and compare to ".minecraft".
  const folderName = ownDir.split('/').pop() || '';
  if (folderName.toLowerCase() === '.minecraft') return true;
  return false;
}

// Actually deletes an instance's files + tracked entry (shared by the plain
// confirm() path and the "Delete Anyway" button on the vanilla-dependency
// warning). `deleteData` additionally wipes the instance's own data folder
// (mods/worlds/saves/config/screenshots) — always false unless the user
// explicitly opted in via the confirm modal's toggle.
async function performInstanceDelete(versionId, inst, deleteData) {
  try {
    if (deleteData && inst && !instanceDataDeletionIsUnsafe(inst)) {
      try {
        await api.deleteInstanceData(inst.directory, inst.minecraft_directory);
      } catch (e) {
        console.error('Failed to delete instance data folder:', e);
        showToast('Instance deleted, but its data folder could not be removed: ' + e, 'error');
      }
    }
    removeVanillaOverride(versionId);
    await api.deleteInstalledVersion(versionId, inst && inst.directory);
    await refreshInstances();
    if (selectedInstanceId === versionId) {
      selectInstance(pickFallbackInstance());
    }
    renderInstanceList();
    showToast('Instance deleted', 'success');
  } catch (e) {
    showToast('Failed to delete instance: ' + e, 'error');
  }
}

// Shows the "other instances need this vanilla instance" warning, listing
// every dependent modded instance, with Cancel / Delete Anyway / Hide.
function showVanillaDeleteWarning(inst, dependents) {
  const overlay = document.getElementById('vanilla-delete-warning-overlay');
  const intro = document.getElementById('vanilla-delete-warning-intro');
  const list = document.getElementById('vanilla-delete-warning-list');
  const name = (inst && (inst.name || inst.version_id)) || 'This instance';

  overlay.dataset.targetId = (inst && inst.version_id) || '';
  intro.textContent = `"${name}" is a vanilla instance that the following instance${dependents.length === 1 ? '' : 's'} need${dependents.length === 1 ? 's' : ''} to run:`;
  list.innerHTML = '';
  dependents.forEach(d => {
    const li = document.createElement('li');
    li.textContent = `${d.name || d.version_id} (${d.minecraft_version} • ${loaderLabel(d.loader)})`;
    list.appendChild(li);
  });
  overlay.classList.remove('hidden');
}

// Shows the crash/troubleshoot window when a launch fails. Right now this
// fires for any launch error, but it's especially aimed at the classic
// "Failed to load version: io error: No such file or directory" case,
// which almost always means the instance's version files are missing or
// corrupt and a reinstall will fix it.
function showCrashTroubleshootWindow(inst, error) {
  const overlay = document.getElementById('crash-troubleshoot-overlay');
  if (!overlay) return;
  const nameEl = document.getElementById('crash-troubleshoot-instance-name');
  const detailsEl = document.getElementById('crash-troubleshoot-details');
  const name = (inst && (inst.name || inst.version_id)) || 'This instance';

  nameEl.textContent = `"${name}"`;
  detailsEl.textContent = String(error);
  overlay.dataset.targetId = (inst && inst.version_id) || '';
  overlay.classList.remove('hidden');
}

// Reinstalls the instance shown in the crash/troubleshoot window using the
// same version/loader it already has, then reselects it once done.
async function troubleshootReinstallInstance(id) {
  const inst = getInstances().find(i => i.version_id === id);
  if (!inst) {
    showToast('Could not find that instance to reinstall', 'error');
    return;
  }
  const zlibOk = await confirmZlibIfConflict(inst.loader);
  if (!zlibOk) return;
  showToast(`Reinstalling ${inst.name || inst.version_id}…`, 'info');
  const targetLoader = (inst.loader && inst.loader.toLowerCase() !== 'unknown') ? inst.loader : 'vanilla';
  const dlId = newInstallDownloadId();
  if (dlWidgetGeneric) dlWidgetGeneric.beginInstanceInstall(dlId, inst.minecraft_version, targetLoader);
  try {
    const newInstance = await api.installVersion(
      inst.minecraft_version,
      targetLoader,
      inst.loader_version || 'latest',
      inst.directory,
      inst.name,
      inst.version_id,
      dlId
    );
    if (inst.version_id !== newInstance.version_id) removeVanillaOverride(inst.version_id);
    await refreshInstances();
    renderInstanceList();
    selectInstance(newInstance.version_id);
    showToast('Instance reinstalled — try launching it again', 'success');
  } catch (e) {
    if (dlWidgetGeneric) dlWidgetGeneric.failInstanceInstall(dlId, String(e));
    showToast('Reinstall failed: ' + e, 'error');
  }
}

// ══════════════════════════════════════════════════════════════════
// JVM ARGUMENTS WINDOW
// ══════════════════════════════════════════════════════════════════
// Shows every JVM argument in effect, lets custom ones be switched
// on/off (off ones are kept in settings.jvm_args_disabled so they can be
// switched back on), edited, deleted or added. The enabled custom args are
// what ends up in the "Global JVM Arguments" field / settings.jvm_args.
let jvmWinEntries = [];   // [{ arg, enabled }]
let jvmWinZgc = true;

function splitJvmArgs(str) {
  return String(str || '').split(/\s+/).map(s => s.trim()).filter(Boolean);
}
function isGcSelectionArg(a) {
  return (a.startsWith('-XX:+Use') && a.endsWith('GC')) || a.startsWith('-XX:-UseZGC');
}

function openJvmArgsWindow() {
  const overlay = document.getElementById('jvm-args-overlay');
  if (!overlay || !settings) return;
  const field = document.getElementById('setting-jvm-args');
  const enabled = splitJvmArgs(field ? field.value : settings.jvm_args);
  const disabled = (settings.jvm_args_disabled || []).filter(a => !enabled.includes(a));
  jvmWinEntries = [
    ...enabled.map(arg => ({ arg, enabled: true })),
    ...disabled.map(arg => ({ arg, enabled: false })),
  ];
  jvmWinZgc = settings.default_zgc_enabled !== false;
  document.getElementById('jvm-args-new').value = '';
  renderJvmArgsWindow();
  overlay.classList.remove('hidden');
}

function closeJvmArgsWindow() {
  document.getElementById('jvm-args-overlay')?.classList.add('hidden');
}

function jvmToggleRow(checked, onChange) {
  const label = document.createElement('label');
  label.className = 'toggle-row';
  label.style.margin = '0';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  const slider = document.createElement('span');
  slider.className = 'toggle-slider';
  label.append(input, slider);
  return label;
}

function jvmRow(label, { on = true, onToggle = null, desc = '', input = null, onRemove = null } = {}) {
  const row = document.createElement('div');
  row.className = 'jvm-args-row' + (on ? '' : ' is-off');
  const main = document.createElement('div');
  main.className = 'jvm-arg-main';
  if (input) {
    main.appendChild(input);
  } else {
    const code = document.createElement('code');
    code.textContent = label;
    main.appendChild(code);
  }
  if (desc) {
    const d = document.createElement('div');
    d.className = 'jvm-arg-desc';
    d.textContent = desc;
    main.appendChild(d);
  }
  row.appendChild(main);
  if (onToggle) {
    row.appendChild(jvmToggleRow(on, onToggle));
  } else {
    const state = document.createElement('span');
    state.className = 'jvm-arg-state';
    state.textContent = 'Always on';
    row.appendChild(state);
  }
  if (onRemove) {
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'jvm-arg-del';
    del.textContent = '✕';
    del.addEventListener('click', onRemove);
    row.appendChild(del);
  }
  return row;
}

function renderJvmArgsWindow() {
  const list = document.getElementById('jvm-args-list');
  if (!list) return;
  list.innerHTML = '';

  // Built in — fixed ones can't be changed here, ZGC can be switched off.
  const maxRam = parseInt(document.getElementById('setting-max-ram')?.value, 10) || settings.max_ram_mb || 4096;
  const minRam = parseInt(document.getElementById('setting-min-ram')?.value, 10) || settings.min_ram_mb || 512;
  list.appendChild(jvmRow(`-Xmx${maxRam}m`, { desc: 'Maximum memory the game can use. Set in the RAM settings.' }));
  list.appendChild(jvmRow(`-Xms${minRam}m`, { desc: 'Memory the game starts with. Set in the RAM settings.' }));
  list.appendChild(jvmRow('-Ddiscordfix=net.minecraft.client.main.Main', { desc: 'Lets Discord detect the game.' }));
  const userChoseGc = jvmWinEntries.some(e => e.enabled && isGcSelectionArg(e.arg));
  list.appendChild(jvmRow('-XX:+UseZGC', {
    on: jvmWinZgc,
    onToggle: (v) => { jvmWinZgc = v; renderJvmArgsWindow(); },
    desc: userChoseGc
      ? 'Default garbage collector. Not used while another collector is on below.'
      : 'Default garbage collector. Only used on Java 15 and newer.',
  }));

  // Custom
  jvmWinEntries.forEach((entry, idx) => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'jvm-arg-input';
    input.value = entry.arg;
    input.spellcheck = false;
    input.addEventListener('change', () => {
      const v = input.value.trim();
      const dup = jvmWinEntries.some((x, i) => i !== idx && x.arg === v);
      if (!v || /\s/.test(v) || !v.startsWith('-') || dup) {
        showToast(dup ? 'That argument is already in the list' : 'A JVM argument must start with "-" and contain no spaces', 'error');
        input.value = entry.arg;
        return;
      }
      entry.arg = v;
      renderJvmArgsWindow();
    });
    list.appendChild(jvmRow('', {
      on: entry.enabled,
      input,
      onToggle: (v) => { entry.enabled = v; renderJvmArgsWindow(); },
      onRemove: () => { jvmWinEntries.splice(idx, 1); renderJvmArgsWindow(); },
    }));
  });
}

function addJvmArgs(text) {
  const tokens = splitJvmArgs(text);
  if (!tokens.length) return false;
  const bad = tokens.find(t => !t.startsWith('-'));
  if (bad) {
    showToast(`"${bad}" isn't a JVM argument — they must start with "-"`, 'error');
    return false;
  }
  let added = 0;
  for (const t of tokens) {
    if (jvmWinEntries.some(e => e.arg === t)) continue;
    jvmWinEntries.push({ arg: t, enabled: true });
    added++;
  }
  if (!added) showToast('Already in the list', 'info');
  renderJvmArgsWindow();
  return added > 0;
}

async function saveJvmArgsWindow() {
  // Anything still typed in the add box counts as "add it".
  const pending = document.getElementById('jvm-args-new');
  if (pending && pending.value.trim()) {
    if (!addJvmArgs(pending.value)) return;
    pending.value = '';
  }
  const field = document.getElementById('setting-jvm-args');
  if (field) field.value = jvmWinEntries.filter(e => e.enabled).map(e => e.arg).join(' ');
  settings.jvm_args_disabled = jvmWinEntries.filter(e => !e.enabled).map(e => e.arg);
  settings.default_zgc_enabled = jvmWinZgc;
  await saveSettingsNow();
  closeJvmArgsWindow();
  showToast('JVM arguments saved', 'success');
}

function initJvmArgsWindow() {
  document.getElementById('btn-open-jvm-args')?.addEventListener('click', openJvmArgsWindow);
  document.getElementById('btn-close-jvm-args')?.addEventListener('click', closeJvmArgsWindow);
  document.getElementById('btn-jvm-args-cancel')?.addEventListener('click', closeJvmArgsWindow);
  document.getElementById('btn-jvm-args-save')?.addEventListener('click', saveJvmArgsWindow);
  document.getElementById('btn-jvm-args-add')?.addEventListener('click', () => {
    const input = document.getElementById('jvm-args-new');
    if (input && addJvmArgs(input.value)) input.value = '';
  });
  document.getElementById('jvm-args-new')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('btn-jvm-args-add')?.click();
    }
  });
}

function initCrashTroubleshootWindow() {
  const overlay = document.getElementById('crash-troubleshoot-overlay');
  if (!overlay) return;
  const close = () => overlay.classList.add('hidden');
  document.getElementById('btn-close-crash-troubleshoot').addEventListener('click', close);
  document.getElementById('btn-crash-troubleshoot-no').addEventListener('click', close);
  document.getElementById('btn-crash-troubleshoot-yes').addEventListener('click', async () => {
    const id = overlay.dataset.targetId;
    close();
    if (id) await troubleshootReinstallInstance(id);
  });
}

// Shows the per-instance troubleshoot window opened via the 🔧 button on
// an instance card. Currently offers a single option: reinstall this
// instance's Minecraft version (with its loader/loader version).
function showInstanceTroubleshootWindow(inst) {
  const overlay = document.getElementById('instance-troubleshoot-overlay');
  if (!overlay) return;
  const nameEl = document.getElementById('instance-troubleshoot-name');
  nameEl.textContent = (inst && (inst.name || inst.version_id)) || '';
  overlay.dataset.targetId = (inst && inst.version_id) || '';
  overlay.classList.remove('hidden');
}

function initInstanceTroubleshootWindow() {
  const overlay = document.getElementById('instance-troubleshoot-overlay');
  if (!overlay) return;
  const close = () => overlay.classList.add('hidden');
  document.getElementById('btn-close-instance-troubleshoot').addEventListener('click', close);
  document.getElementById('btn-instance-troubleshoot-reinstall').addEventListener('click', async () => {
    const id = overlay.dataset.targetId;
    close();
    if (id) await troubleshootReinstallInstance(id);
  });
}

function initInstanceActions() {
  // Show Skin (optional fallback if present)
  document.getElementById('btn-show-skin')?.addEventListener('click', () => {
    openSkinViewerModal();
  });

  // Play
  async function launchSelectedInstance(offlineOverride, force = false) {
    if (!selectedInstanceId) return;
    const btn = document.getElementById('btn-play');
    // Track which instance this launch is for — if the user clicks a different
    // instance card mid-launch, selectInstance() re-enables the button for
    // the new selection and we should NOT re-disable it at the end.
    const launchingId = selectedInstanceId;
    btn.disabled = true;
    updatePlayGearEnabled();
    btn.dataset.launching = '1';
    btn.innerHTML = `<svg class="btn-play-hourglass" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6 2h12"></path>
      <path d="M6 22h12"></path>
      <path d="M6 2c0 4.5 5.5 5.5 5.5 8s-5.5 3.5-5.5 8"></path>
      <path d="M18 2c0 4.5-5.5 5.5-5.5 8s5.5 3.5 5.5 8"></path>
    </svg> LAUNCHING…`;
    const inst = getInstances().find(i => i.version_id === selectedInstanceId);

    // If a launch doesn't resolve within 5s (usually a broken/corrupt
    // instance hanging on startup), stop waiting and let the user retry or
    // troubleshoot instead of leaving the button stuck on "LAUNCHING…"
    // forever. The real launch call keeps running in the background; if it
    // eventually succeeds after we've already timed out, we still pick that
    // up and refresh the running-instances list.
    //
    // Exception: the very first launch of a Minecraft version often needs
    // Smart Java Detection to download a matching JDK first, which can take
    // well over 5 seconds on a slow connection. While a Java install is
    // actively in progress (tracked via the `java-install-progress` events)
    // we keep extending the wait instead of declaring the launch broken —
    // otherwise the UI would "cancel" and show the crash-troubleshoot
    // window in the middle of a perfectly normal Java download.
    let timedOut = false;
    try {
      if (inst) {
        api.updateDiscordPresence('Instances', inst.name || inst.version_id, inst.minecraft_version).catch(() => { });
      }
      // If the user wants eyes on the log from the very first click, pop
      // the console open now — before we even know if the launch will
      // succeed — so slow startups (Java download, asset verification,
      // etc.) are visible the whole way through instead of just showing
      // "LAUNCHING…" with no detail.
      if (settings && settings.auto_open_console_on_launch) {
        openInstanceConsole(selectedInstanceId, inst && (inst.name || inst.version_id));
      }

      // `undefined` here means "no explicit per-launch choice" — the
      // backend falls back to the saved "Always Launch Offline" setting.
      const launchPromise = api.launchGame(selectedInstanceId, offlineOverride, null, null, force);
      launchPromise.then(() => {
        if (timedOut) {
          showToast(`"${(inst && (inst.name || inst.version_id)) || selectedInstanceId}" launched (after a delay)`, 'success');
          refreshRunningInstances();
        }
      }).catch(() => { });

      // Mark launch verify as starting immediately so the timeout window
      // doesn't start prematurely before the first backend event arrives
      launchVerifyInProgress = true;
      lastDownloadActivityTime = Date.now();

      const CHECK_INTERVAL_MS = 3000;
      const IDLE_TIMEOUT_MS = 60000; // 60s without any download/verify activity before timing out
      let idleStart = Date.now();

      const timeoutPromise = new Promise((_, reject) => {
        const check = () => {
          setTimeout(() => {
            const now = Date.now();
            const hasRecentActivity = (now - lastDownloadActivityTime) < 15000;
            if (javaInstallInProgress || launchVerifyInProgress || activeDownloadInProgress || hasRecentActivity) {
              idleStart = now;
              check();
              return;
            }
            if (now - idleStart < IDLE_TIMEOUT_MS) {
              check();
              return;
            }
            timedOut = true;
            reject(new Error('Launch timed out: no process detected and no active downloads'));
          }, CHECK_INTERVAL_MS);
        };
        check();
      });

      await Promise.race([launchPromise, timeoutPromise]);
      showToast('Game launched!', 'success');
    } catch (e) {
      if (timedOut) {
        showToast('Launch timed out — the instance may be slow to start or broken', 'error');
        showCrashTroubleshootWindow(inst, 'Launch timed out after 20 seconds. This usually means the instance is broken or missing files.');
      } else {
        const errStr = String(e || '');
        // Silently swallow "Launch cancelled by user" — this fires when the
        // user kills a starting instance before it fully launches (e.g. via
        // the running-instances widget's Stop button). It's intentional and
        // expected, not an error the user needs to act on.
        if (errStr.toLowerCase().includes('launch cancelled by user') || errStr.toLowerCase().includes('cancelled by user')) {
          // no-op: user intentionally stopped the launch
        } else if (errStr.toLowerCase().includes('already running')) {
          const instName = (inst && (inst.name || inst.version_id)) || 'This instance';
          const shouldRelaunch = await showConfirmDialog({
            type: 'warning',
            title: 'Instance Already Running',
            message: `"${instName}" is already running. Do you want to launch it again?`,
            confirmText: 'Launch Again',
            isDanger: false,
          });
          if (shouldRelaunch) {
            await launchSelectedInstance(offlineOverride, true);
            await refreshRunningInstances();
            return;
          }
        } else if (errStr.includes('xrandr') || errStr.includes('xorg-xrandr')) {
          showXrandrWarningModal(() => {
            document.getElementById('btn-play')?.click();
          });
        } else {
          showToast('Launch failed: ' + e, 'error');
          showCrashTroubleshootWindow(inst, e);
        }
      }
    }
    // Only update the button's disabled state if we're still looking at the
    // same instance that was just launched.  If the user clicked a different
    // card mid-launch, selectInstance() already re-enabled the button for
    // that new selection — we must not override it here.
    if (selectedInstanceId === launchingId) {
      btn.disabled = false;
      updatePlayGearEnabled();
    }
    delete btn.dataset.launching;
    await refreshRunningInstances();
  }

  window.launchSelectedInstance = launchSelectedInstance;
  document.getElementById('btn-play').addEventListener('click', () => launchSelectedInstance(undefined));

  // Delete
  document.getElementById('btn-delete-instance').addEventListener('click', async () => {
    if (!selectedInstanceId) return;
    const delBtn = document.getElementById('btn-delete-instance');
    const inst = getInstances().find(i => i.version_id === selectedInstanceId);
    const isVanilla = !inst || !inst.loader || inst.loader.toLowerCase() === 'vanilla';



    const instName = (inst && (inst.name || inst.version_id)) || selectedInstanceId;
    const doDelete = async (deleteData) => {
      if (delBtn) delBtn.classList.remove('is-open');
      await performInstanceDelete(selectedInstanceId, inst, deleteData);
    };

    if (settings && settings.confirm_destructive_actions === false) {
      // Skip-confirmation users never see the toggle, so this path never
      // touches instance data — only ever the version folder.
      await doDelete(false);
    } else {
      const dataUnsafe = instanceDataDeletionIsUnsafe(inst);
      // For instances with their own dedicated directory (a modpack installed
      // into !Instances/<name> or a user-chosen custom path), pre-tick the
      // "also delete instance data" checkbox — their data folder is entirely
      // separate from the shared .minecraft directory, so wiping it is always
      // safe and is what most users expect when they say "delete this modpack".
      // The user can still un-tick it if they want to keep the folder.
      const dataDeletionDefaultOn = !dataUnsafe;
      if (delBtn) delBtn.classList.add('is-open');
      showInstanceConfirmModal({
        type: 'delete',
        title: 'Delete Instance',
        message: `Delete "${instName}"? This permanently removes its folder from .minecraft/versions and cannot be undone.`,
        confirmText: 'Delete Instance',
        isDanger: true,
        dataToggle: {
          show: true,
          disabled: dataUnsafe,
          defaultChecked: dataDeletionDefaultOn,
          disabledReason: "Not available — this instance stores its data in your main .minecraft folder, shared with other instances.",
        },
        onConfirm: doDelete,
        onCancel: () => {
          if (delBtn) delBtn.classList.remove('is-open');
        }
      });
    }
  });

  // Vanilla-instance delete dependency warning: Cancel / Delete Anyway / Hide
  const vanillaWarningOverlay = document.getElementById('vanilla-delete-warning-overlay');
  const closeVanillaWarning = () => {
    vanillaWarningOverlay.classList.add('hidden');
    document.getElementById('btn-delete-instance')?.classList.remove('is-open');
  };
  document.getElementById('btn-close-vanilla-delete-warning').addEventListener('click', closeVanillaWarning);
  document.getElementById('btn-vanilla-delete-cancel').addEventListener('click', closeVanillaWarning);

  document.getElementById('btn-vanilla-delete-anyway').addEventListener('click', async () => {
    const id = vanillaWarningOverlay.dataset.targetId;
    const inst = getInstances().find(i => i.version_id === id);
    closeVanillaWarning();
    if (!id) return;
    await performInstanceDelete(id, inst);
  });

  document.getElementById('btn-vanilla-delete-hide').addEventListener('click', async () => {
    const id = vanillaWarningOverlay.dataset.targetId;
    const inst = getInstances().find(i => i.version_id === id);
    closeVanillaWarning();
    if (!id) return;
    try {
      await api.hideInstance(id);
      await refreshInstances();
      if (selectedInstanceId === id) {
        selectInstance(pickFallbackInstance());
      }
      renderInstanceList();
      renderHiddenInstancesSettings();
      showToast(`"${(inst && (inst.name || inst.version_id)) || id}" hidden — unhide it anytime from Settings`, 'success');
    } catch (e) {
      showToast('Failed to hide instance: ' + e, 'error');
    }
  });

  // Create Shortcut
  document.getElementById('btn-create-shortcut')?.addEventListener('click', () => {
    openCreateShortcutModal();
  });

  // Initialize Choose a Type / Instance Creator Section
  creatorApi = initInstanceCreator({
    onProceedWithMinecraftInstance: async (options) => {
      const opts = typeof options === 'string' ? { name: options } : (options || {});
      // Full creation options are provided from Step 5 of the wizard
      if (opts.version && opts.name) {
        const mcVersion = opts.version;
        let loader = opts.loader || 'Vanilla';
        let loaderVersion = normalizeLoaderVersionValue(opts.loaderVersion);
        if (loader.toLowerCase() === 'vanilla') loader = 'vanilla';

        const zlibOk = await confirmZlibIfConflict(loader);
        if (!zlibOk) return;

        const name = opts.name;
        let directory = null;
        if (opts.folderType === 'custom' && opts.customPath) {
          directory = opts.customPath;
        } else if (opts.folderType === 'isolated') {
          const baseDir = defaultMcDirCache || (settings && settings.game_directory) || '';
          const safeName = name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Instance';
          directory = baseDir ? `${baseDir}/!Instances/${safeName}` : null;
        }

        const javaPath = opts.javaPath || '';
        const minRamMb = opts.minRam || null;
        const maxRamMb = opts.maxRam || null;
        const jvmArgs = opts.jvmArgs || '';
        const alwaysOffline = !!opts.alwaysOffline;
        const skipAssets = !!opts.skipAssets;

        const installKey = (directory || name).toLowerCase();
        if (activeInstallKeys.has(installKey)) {
          showToast(`"${name}" is already being installed — pick a different name or folder`, 'error');
          return;
        }
        activeInstallKeys.add(installKey);
        const dlId = newInstallDownloadId();

        showToast(`Installing ${name}…`, 'info');
        if (dlWidgetGeneric) dlWidgetGeneric.beginInstanceInstall(dlId, mcVersion, loader);

        try {
          const result = await api.installVersion(mcVersion, loader, loaderVersion, directory, name, null, dlId, skipAssets);
          if (result && result.version_id) {
            addVanillaOverride(result.version_id);
            try { await api.unhideInstance(result.version_id); } catch (e) { /* fine */ }
            if (javaPath || minRamMb || maxRamMb || jvmArgs || alwaysOffline) {
              try {
                await api.updateInstance(result.version_id, name, loaderVersion, javaPath, minRamMb, maxRamMb, jvmArgs, undefined, undefined, alwaysOffline);
              } catch (e) {
                console.warn('Could not set initial instance settings:', e);
              }
            }
            // The icon picked in step 5 of the creator ("Default" = loader logo).
            const pickedIcon = opts.icon;
            try {
              if (pickedIcon && pickedIcon.type === 'custom' && pickedIcon.dataUrl) {
                await setInstanceIconFromDataUrl(result.version_id, pickedIcon.dataUrl);
              } else if (pickedIcon && pickedIcon.type === 'library' && pickedIcon.value) {
                await api.setInstanceIcon(result.version_id, { libraryId: pickedIcon.value });
              } else if (pickedIcon && pickedIcon.type === 'preset' && pickedIcon.value && pickedIcon.value !== 'default') {
                await api.setInstanceIcon(result.version_id, { preset: pickedIcon.value });
              }
            } catch (e) {
              console.warn('Could not set the instance icon:', e);
            }
          }
          await refreshInstances();
          showToast('Instance installed!', 'success');
          renderInstanceList();
          if (result && result.version_id) {
            selectInstance(result.version_id);
          }
        } catch (e) {
          console.error('Error in installVersion:', e);
          showToast(`Install failed: ${e}`, 'error');
        } finally {
          activeInstallKeys.delete(installKey);
        }
      }
    },
    isModpackBusy: modpackBusy,
    onImportModpack: async (opts) => {
      if (modpackBusy()) return;
      activeModpackJob = opts.name;
      try {
        await runCreatorImport(opts);
      } finally {
        activeModpackJob = null;
      }
    }
  });

  async function runCreatorImport({ filePath, name, useCustomDir, customDir, skipAssets }) {
      const zlibOk = await confirmZlibIfConflict(null);
      if (!zlibOk) return;

      const installKey = (customDir || name).toLowerCase();
      if (activeInstallKeys.has(installKey)) {
        showToast(`"${name}" is already being imported or installed`, 'error');
        return;
      }
      activeInstallKeys.add(installKey);

      showToast(`Importing modpack "${name}"…`, 'info');

      if (dlWidgetGeneric) {
        dlWidgetGeneric.begin(MODPACK_IMPORT_CARD_ID, `Modpack: ${name}`, 'Reading modpack…', {
          determinate: true,
          withStats: true,
          icon: 'mod',
          onCancel: async () => {
            modpackImportTaskRunning = false;
            activeInstallKeys.delete(installKey);
            showToast(`Cancelled import of "${name}"`, 'info');
          },
        });
      }

      const unlisten = await api.onModpackImportProgress((e) => {
        const p = e.payload || {};
        const pct = Math.max(0, Math.min(100, p.percent || 0));

        if (!dlWidgetGeneric) return;
        const activeFiles = p.active_files || [];
        const fileLabel = activeFiles.length === 0
          ? ''
          : activeFiles.length === 1
            ? activeFiles[0].name
            : `${activeFiles[0].name} +${activeFiles.length - 1} more`;
        dlWidgetGeneric.update(
          MODPACK_IMPORT_CARD_ID,
          `Modpack: ${name}`,
          p.message || p.stage || '',
          pct,
          {
            file: fileLabel,
            speed: p.speed_bps ? fmtSpeed(p.speed_bps) : '—',
            eta: p.eta_seconds != null ? fmtEta(p.eta_seconds) : '—',
            downloaded: p.downloaded_bytes ? fmtBytes(p.downloaded_bytes) : '—',
          }
        );
        if (p.stage === 'downloading') {
          dlWidgetGeneric.reconcileActiveFiles(MODPACK_IMPORT_CARD_ID, activeFiles);
        }
      });

      try {
        const result = await api.importModpack(
          filePath,
          name,
          useCustomDir,
          useCustomDir ? customDir : null,
          skipAssets
        );
        await applyPendingModpackIcon(filePath, result);
        await refreshInstances();
        renderInstanceList();
        if (result && result.instance && result.instance.version_id) {
          selectInstance(result.instance.version_id);
        }
        let msg = `Imported "${name}"`;
        if (result.failed_files && result.failed_files.length > 0) {
          msg += ` — ${result.failed_files.length} file(s) failed to download`;
        }
        if (result.unresolved_curseforge_mods) {
          msg += ` — ${result.unresolved_curseforge_mods} CurseForge mod(s) need to be added manually (via Discover)`;
        }
        showToast(msg, result.failed_files && result.failed_files.length > 0 ? 'warning' : 'success');
        if (dlWidgetGeneric) {
          dlWidgetGeneric.end(MODPACK_IMPORT_CARD_ID, true, `Imported "${name}"`);
        }
      } catch (e) {
        showToast('Failed to import modpack: ' + e, 'error');
        if (dlWidgetGeneric) {
          dlWidgetGeneric.end(MODPACK_IMPORT_CARD_ID, false, 'Import failed');
        }
      } finally {
        activeInstallKeys.delete(installKey);
        if (typeof unlisten === 'function') unlisten();
      }
  }

  // Edit Instance overlay
  const editOverlay = document.getElementById('edit-instance-overlay');
  const editLoaderVersionTile = document.getElementById('edit-inst-loader-version-tile');
  const editMcVersionSelect = document.getElementById('edit-inst-mc-version');
  const editLoaderInput = document.getElementById('edit-inst-loader');
  const editAdvancedIsland = document.getElementById('edit-inst-advanced-island');
  const btnToggleEditAdvanced = document.getElementById('btn-toggle-edit-advanced');
  const btnCopyEditDir = document.getElementById('btn-copy-edit-dir');
  const editInstSubtitle = document.getElementById('edit-inst-subtitle');
  const editJavaSelect = document.getElementById('edit-inst-java-select');
  const editMinRamInput = document.getElementById('edit-inst-min-ram');
  const editMaxRamInput = document.getElementById('edit-inst-max-ram');
  const editJvmArgsInput = document.getElementById('edit-inst-jvm-args');

  // Initialize loader button icons
  const editLoaderImgVanilla = document.getElementById('edit-loader-img-vanilla');
  if (editLoaderImgVanilla) editLoaderImgVanilla.src = iconVanilla;
  const editLoaderImgFabric = document.getElementById('edit-loader-img-fabric');
  if (editLoaderImgFabric) editLoaderImgFabric.src = iconFabric;
  const editLoaderImgForge = document.getElementById('edit-loader-img-forge');
  if (editLoaderImgForge) editLoaderImgForge.src = iconForge;
  const editLoaderImgNeoforge = document.getElementById('edit-loader-img-neoforge');
  if (editLoaderImgNeoforge) editLoaderImgNeoforge.src = iconNeoforge;
  const editLoaderImgQuilt = document.getElementById('edit-loader-img-quilt');
  if (editLoaderImgQuilt) editLoaderImgQuilt.src = iconQuilt;

  function setEditLoader(loader) {
    let norm = (loader || 'Vanilla').trim();
    if (norm.toLowerCase() === 'unknown') {
      norm = 'Vanilla';
    }
    if (editLoaderInput) editLoaderInput.value = norm;

    const btns = document.querySelectorAll('#edit-inst-loader-buttons .hypr-loader-btn');
    let anyMatched = false;
    btns.forEach(btn => {
      const match = btn.getAttribute('data-loader').toLowerCase() === norm.toLowerCase();
      btn.classList.toggle('active', match);
      if (match) anyMatched = true;
    });
    if (!anyMatched) {
      btns.forEach(btn => {
        if (btn.getAttribute('data-loader').toLowerCase() === 'vanilla') {
          btn.classList.add('active');
        }
      });
      if (editLoaderInput) editLoaderInput.value = 'Vanilla';
      norm = 'Vanilla';
    }

    const isVanilla = norm.toLowerCase() === 'vanilla';
    if (editLoaderVersionTile) {
      editLoaderVersionTile.classList.toggle('hidden', isVanilla);
    }
    // A different loader means a different version list — reset to latest
    // (the open handler re-applies the instance's own version afterwards).
    refreshEditLoaderVersions('');
  }

  function refreshEditLoaderVersions(preferred) {
    const el = document.getElementById('edit-inst-loader-version');
    return loadLoaderVersions(el, editLoaderInput ? editLoaderInput.value : '', editMcVersionSelect ? editMcVersionSelect.value : '', preferred);
  }
  editMcVersionSelect?.addEventListener('change', () => {
    const el = document.getElementById('edit-inst-loader-version');
    refreshEditLoaderVersions(el ? el.value : '');
  });

  const editLoaderBtns = document.querySelectorAll('#edit-inst-loader-buttons .hypr-loader-btn');
  editLoaderBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const loader = btn.getAttribute('data-loader');
      setEditLoader(loader);
    });
  });

  async function populateEditJavaDropdown(selectedJava) {
    if (!editJavaSelect) return;
    editJavaSelect.innerHTML = `
      <option value="">Use Settings (Default)</option>
      <option value="__smart__">✦ Smart Java Detection (Auto)</option>
    `;
    let installs = _lastJavaInstallations;
    if (!installs || installs.length === 0) {
      try {
        installs = await api.listJavaInstallations();
        _lastJavaInstallations = installs || [];
      } catch (_) {
        installs = [];
      }
    }
    (installs || []).forEach(inst => {
      const opt = document.createElement('option');
      opt.value = inst.path;
      opt.textContent = javaOptionLabel(inst);
      editJavaSelect.appendChild(opt);
    });
    editJavaSelect.value = selectedJava || '';
  }

  if (btnToggleEditAdvanced && editAdvancedIsland) {
    btnToggleEditAdvanced.addEventListener('click', () => {
      const isExpanded = btnToggleEditAdvanced.getAttribute('aria-expanded') === 'true';
      btnToggleEditAdvanced.setAttribute('aria-expanded', String(!isExpanded));
      editAdvancedIsland.classList.toggle('hidden', isExpanded);
    });
  }

  if (btnCopyEditDir) {
    btnCopyEditDir.addEventListener('click', () => {
      const dirText = document.getElementById('edit-inst-dir').textContent;
      if (dirText && dirText !== '—') {
        navigator.clipboard.writeText(dirText).then(() => {
          btnCopyEditDir.textContent = 'Copied!';
          setTimeout(() => { btnCopyEditDir.textContent = 'Copy'; }, 1500);
        }).catch(err => {
          console.error('Failed to copy directory:', err);
        });
      }
    });
  }

  const btnOpenEditDir = document.getElementById('btn-open-edit-dir');
  if (btnOpenEditDir) {
    btnOpenEditDir.addEventListener('click', async () => {
      const inst = getInstances().find(i => i.version_id === selectedInstanceId);
      const dir = (inst && inst.directory) || (settings && settings.game_directory) || null;
      try {
        await api.openInstanceFolder(dir);
      } catch (e) {
        showToast('Failed to open folder: ' + e, 'error');
      }
    });
  }

  document.getElementById('btn-edit-instance').addEventListener('click', async () => {
    if (!selectedInstanceId) return;
    const inst = getInstances().find(i => i.version_id === selectedInstanceId);
    if (!inst) return;

    document.getElementById('edit-inst-name').value = inst.name || inst.version_id;
    pendingEditIcon = undefined;
    const editIconPreview = document.getElementById('edit-inst-icon-preview');
    if (editIconPreview) setInstanceIconOnImg(editIconPreview, inst);
    refreshEditIconLibrary();
    // Permanent, read-only instance ID (never sent back on save).
    const idInput = document.getElementById('edit-inst-id');
    if (idInput) idInput.value = inst.id || '';
    const idCopyBtn = document.getElementById('btn-copy-inst-id');
    if (idCopyBtn) {
      idCopyBtn.onclick = async () => {
        if (!inst.id) return;
        try { await navigator.clipboard.writeText(inst.id); showToast('Instance ID copied.', 'success'); }
        catch { idInput?.select(); document.execCommand && document.execCommand('copy'); }
      };
    }
    if (editInstSubtitle) {
      editInstSubtitle.textContent = inst.name || inst.version_id;
    }
    setEditLoader(loaderLabel(inst.loader));
    const editLoaderVersionSel = document.getElementById('edit-inst-loader-version');
    renderLoaderVersionOptions(editLoaderVersionSel, [], new Set(), inst.loader_version);
    document.getElementById('edit-inst-dir').textContent = formatDirectoryForDisplay(inst.directory || (settings ? settings.game_directory : '—'));
    
    // Per-instance advanced options
    if (editMinRamInput) editMinRamInput.value = inst.min_ram_mb || '';
    if (editMaxRamInput) editMaxRamInput.value = inst.max_ram_mb || '';
    if (editJvmArgsInput) editJvmArgsInput.value = inst.jvm_args || '';
    const editAlwaysOfflineChk = document.getElementById('edit-inst-always-offline');
    const editSkipAssetsChk = document.getElementById('edit-inst-skip-assets');
    if (editAlwaysOfflineChk) editAlwaysOfflineChk.checked = !!inst.always_offline;
    // On by default every time the editor opens (it only affects a reinstall,
    // it isn't stored per-instance).
    if (editSkipAssetsChk) editSkipAssetsChk.checked = true;
    populateEditJavaDropdown(inst.java_path);

    editMcVersionSelect.innerHTML = '<option>Loading…</option>';

    // Collapse advanced options by default on open
    if (btnToggleEditAdvanced && editAdvancedIsland) {
      btnToggleEditAdvanced.setAttribute('aria-expanded', 'false');
      editAdvancedIsland.classList.add('hidden');
    }

    // Show the overlay right away — fetching the Minecraft version list can
    // take a moment on the first open (network round trip for the Mojang
    // manifest), and waiting on that before showing anything made "Edit"
    // feel slow. Populate the dropdown in the background instead.
    const editBtn = document.getElementById('btn-edit-instance');
    if (editBtn) editBtn.classList.add('is-open');
    editOverlay.classList.remove('hidden');
    const initialMcVer = (inst.minecraft_version && isLikelyMcVersion(inst.minecraft_version)) ? inst.minecraft_version : (isLikelyMcVersion(inst.version_id) ? inst.version_id : null);
    loadMcVersions(editMcVersionSelect, initialMcVer).catch(e => {
      console.error('Failed to load MC versions for edit overlay:', e);
    }).finally(() => {
      refreshEditLoaderVersions(inst.loader_version);
    });
  });
  function closeEditInstanceOverlay() {
    editOverlay.classList.add('hidden');
    document.getElementById('btn-edit-instance')?.classList.remove('is-open');
  }
  document.getElementById('btn-cancel-edit-instance').addEventListener('click', closeEditInstanceOverlay);
  {
    const iconFile = document.getElementById('edit-inst-icon-file');
    const iconPreview = document.getElementById('edit-inst-icon-preview');
    const iconGrid = document.getElementById('edit-inst-icon-library');
    const iconAddBtn = document.getElementById('btn-edit-inst-icon-change');
    const setPreview = (src) => { if (iconPreview) { iconPreview.onerror = null; iconPreview.src = src; } };

    // Every icon ever added is offered again here; click one to use it.
    refreshEditIconLibrary = (activeId) => renderLibraryButtons(iconGrid, {
      activeId: activeId || null,
      onPick: (icon, btn) => {
        iconGrid.querySelectorAll('.creator-icon-option').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        pendingEditIcon = { libraryId: icon.id };
        setPreview(iconFileUrl(icon.path));
      },
      onRemoved: (icon) => {
        if (pendingEditIcon && pendingEditIcon.libraryId === icon.id) pendingEditIcon = undefined;
      },
    });

    iconAddBtn?.addEventListener('click', () => { if (iconFile) { iconFile.multiple = true; iconFile.click(); } });
    iconFile?.addEventListener('change', async () => {
      const files = Array.from(iconFile.files || []);
      iconFile.value = '';
      let last = null;
      for (const file of files) {
        try { last = await fileToLibraryIcon(file); } catch (e) { showToast('Could not read that image', 'error'); }
      }
      if (last) {
        pendingEditIcon = { libraryId: last.id };
        setPreview(iconFileUrl(last.path));
        await refreshEditIconLibrary(last.id);
      }
    });
    document.getElementById('btn-edit-inst-icon-reset')?.addEventListener('click', () => {
      pendingEditIcon = null;
      iconGrid?.querySelectorAll('.creator-icon-option').forEach(b => b.classList.remove('active'));
      const inst = getInstances().find(i => i.version_id === selectedInstanceId);
      setPreview(loaderIcon(inst && inst.loader));
    });
  }
  document.getElementById('btn-cancel-edit-instance-2').addEventListener('click', closeEditInstanceOverlay);
  document.getElementById('btn-save-edit-instance').addEventListener('click', async () => {
    if (!selectedInstanceId) return;
    const inst = getInstances().find(i => i.version_id === selectedInstanceId);
    if (!inst) return;

    const name = document.getElementById('edit-inst-name').value.trim();
    const newMcVersion = editMcVersionSelect ? editMcVersionSelect.value : '';
    if (!newMcVersion || newMcVersion === 'Loading…' || newMcVersion === 'Fetching versions…' || newMcVersion === 'No versions found' || !isLikelyMcVersion(newMcVersion)) {
      showToast('Please wait for Minecraft versions to load or select a valid version', 'error');
      return;
    }

    let rawLoader = (editLoaderInput ? editLoaderInput.value : 'Vanilla') || 'Vanilla';
    let newLoader = rawLoader.trim().toLowerCase();
    if (!newLoader || newLoader === 'unknown') newLoader = 'vanilla';
    const loaderVersion = normalizeLoaderVersionValue(document.getElementById('edit-inst-loader-version').value);
    const currentLoaderVersion = normalizeLoaderVersionValue(inst.loader_version);
    
    const javaPath = editJavaSelect ? editJavaSelect.value : '';
    const minRamMb = editMinRamInput && editMinRamInput.value ? parseInt(editMinRamInput.value) : null;
    const maxRamMb = editMaxRamInput && editMaxRamInput.value ? parseInt(editMaxRamInput.value) : null;
    const jvmArgs = editJvmArgsInput ? editJvmArgsInput.value.trim() : '';
    const alwaysOffline = !!document.getElementById('edit-inst-always-offline')?.checked;
    const skipAssets = !!document.getElementById('edit-inst-skip-assets')?.checked;

    const currentMc = (inst.minecraft_version && isLikelyMcVersion(inst.minecraft_version)) ? inst.minecraft_version : (isLikelyMcVersion(inst.version_id) ? inst.version_id : null);
    const currentLoader = (inst.loader && inst.loader.toLowerCase() !== 'unknown') ? inst.loader.toLowerCase() : null;

    const versionOrLoaderChanged =
      (currentMc !== null && newMcVersion !== currentMc) ||
      (currentLoader !== null && newLoader !== currentLoader) ||
      (newLoader !== 'vanilla' && loaderVersion !== currentLoaderVersion) ||
      (currentLoader === null);

    const saveBtn = document.getElementById('btn-save-edit-instance');
    saveBtn.disabled = true;

    let reinstallDlId = null;
    // Renaming a loader instance also renames its folder, i.e. changes its
    // id — keep track of the id it has afterwards so we re-select the right one.
    let keepId = selectedInstanceId;
    try {
      if (!versionOrLoaderChanged) {
        // Nothing that requires a reinstall changed — update metadata & advanced settings
        const updated = await api.updateInstance(selectedInstanceId, name || null, loaderVersion || 'latest', javaPath, minRamMb, maxRamMb, jvmArgs, newLoader, newMcVersion, alwaysOffline);
        if (updated && updated.version_id) keepId = updated.version_id;
        await applyPendingEditIcon(keepId);
      } else {
        // Minecraft version and/or loader changed — reinstall with new version
        closeEditInstanceOverlay();
        showToast(`Reinstalling ${name || inst.name} as ${newMcVersion} (${loaderLabel(newLoader)})…`, 'info');
        reinstallDlId = newInstallDownloadId();
        if (dlWidgetGeneric) dlWidgetGeneric.beginInstanceInstall(reinstallDlId, newMcVersion, newLoader);
        const newInstance = await api.installVersion(newMcVersion, newLoader, loaderVersion, inst.directory, name || inst.name, inst.version_id, reinstallDlId, skipAssets);
        // Persist advanced settings onto the newly created instance record
        try {
          await api.updateInstance(newInstance.version_id, name || null, loaderVersion || 'latest', javaPath, minRamMb, maxRamMb, jvmArgs, newLoader, newMcVersion, alwaysOffline);
        } catch (_) {}
        await applyPendingEditIcon(newInstance.version_id);
        // DO NOT call deleteInstalledVersion: install_minecraft with old_version_id
        // already safely replaced old_version_id and protected shared vanilla folders!
        // The old id is gone for good — forget any "show this vanilla version"
        // override for it so it can't come back as a second instance.
        if (inst.version_id !== newInstance.version_id) removeVanillaOverride(inst.version_id);
        await refreshInstances();
        renderInstanceList();
        selectInstance(newInstance.version_id);
        showToast('Instance reinstalled', 'success');
        saveBtn.disabled = false;
        return;
      }
      await refreshInstances();
      renderInstanceList();
      selectInstance(keepId);
      closeEditInstanceOverlay();
      showToast('Instance updated', 'success');
    } catch (e) {
      if (dlWidgetGeneric && reinstallDlId) dlWidgetGeneric.failInstanceInstall(reinstallDlId, String(e));
      showToast('Failed to update instance: ' + e, 'error');
    } finally {
      saveBtn.disabled = false;
    }
  });

  // Directory choice (default vs separated vs custom)
  const dirDefaultRadio = document.getElementById('inst-dir-default');
  const dirSeparatedRadio = document.getElementById('inst-dir-separated');
  const dirCustomRadio = document.getElementById('inst-dir-custom');
  const dirPathRow = document.getElementById('inst-dir-path-row');
  const dirPathInput = document.getElementById('inst-dir-path');
  const dirBrowseBtn = document.getElementById('inst-dir-browse');
  const dirSeparatedCard = document.getElementById('dir-opt-separated-card');
  const dirDefaultCard = document.getElementById('dir-opt-default-card');
  const dirCustomCard = document.getElementById('dir-opt-custom-card');

  function syncDirRowVisibility() {
    if (dirPathRow) dirPathRow.classList.toggle('hidden', !dirCustomRadio.checked);
    if (dirSeparatedCard) dirSeparatedCard.classList.toggle('active', !!dirSeparatedRadio.checked);
    if (dirDefaultCard) dirDefaultCard.classList.toggle('active', !!dirDefaultRadio.checked);
    if (dirCustomCard) dirCustomCard.classList.toggle('active', !!dirCustomRadio.checked);
  }
  if (dirDefaultRadio && dirCustomRadio) {
    dirDefaultRadio.addEventListener('change', syncDirRowVisibility);
    dirCustomRadio.addEventListener('change', syncDirRowVisibility);
  }
  if (dirSeparatedRadio) {
    dirSeparatedRadio.addEventListener('change', syncDirRowVisibility);
  }
  if (dirBrowseBtn) {
    dirBrowseBtn.addEventListener('click', async () => {
      try {
        const picked = await window.__TAURI__.dialog.open({ directory: true, multiple: false });
        if (picked) {
          dirPathInput.value = sanitizePickedPath(Array.isArray(picked) ? picked[0] : picked);
          dirCustomRadio.checked = true;
          syncDirRowVisibility();
        }
      } catch (e) {
        showToast('Could not open folder picker: ' + e, 'error');
      }
    });
  }

  initCreateShortcutModal();
}

// ═══════════════════════════════════════════════════════════════════
// CREATE INSTANCE SHORTCUT MODAL
// ═══════════════════════════════════════════════════════════════════
let shortcutAccountsCache = [];

async function openCreateShortcutModal() {
  if (!selectedInstanceId) return;
  const inst = getInstances().find(i => i.version_id === selectedInstanceId);
  if (!inst) return;

  const overlay = document.getElementById('create-shortcut-overlay');
  if (!overlay) return;

  const titleEl = document.getElementById('shortcut-inst-title');
  const subEl = document.getElementById('shortcut-inst-sub');
  const iconImg = document.getElementById('shortcut-icon-img');
  const nameInput = document.getElementById('shortcut-name-input');
  const accountSelect = document.getElementById('shortcut-account-select');
  const destDesktop = document.getElementById('shortcut-dest-desktop');
  const destAppMenu = document.getElementById('shortcut-dest-appmenu');
  const appMenuLabel = document.getElementById('shortcut-appmenu-label');
  const appMenuHint = document.getElementById('shortcut-appmenu-hint');
  const offlineToggle = document.getElementById('shortcut-offline-toggle');

  if (titleEl) titleEl.textContent = inst.name || inst.version_id;
  const loaderStr = (inst.loader && inst.loader !== 'vanilla') ? loaderLabel(inst.loader) : 'Vanilla';
  if (subEl) subEl.textContent = `${inst.minecraft_version || inst.version_id} • ${loaderStr}`;

  if (iconImg) {
    setInstanceIconOnImg(iconImg, inst);
    iconImg.alt = loaderLabel(inst.loader);
  }

  if (nameInput) {
    nameInput.value = inst.name || inst.version_id;
  }

  const isWin = /Win/i.test(navigator.platform) || /Windows/i.test(navigator.userAgent);
  if (appMenuLabel) {
    appMenuLabel.textContent = isWin ? 'Start Menu' : 'Search / App Menu';
  }
  if (appMenuHint) {
    appMenuHint.textContent = isWin
      ? 'Add to Windows Start Menu so it appears in search'
      : 'Add to Application Menu so it appears in system search';
  }

  if (destDesktop) destDesktop.checked = true;
  if (destAppMenu) destAppMenu.checked = true;
  if (offlineToggle) offlineToggle.checked = false;

  // Advanced Options always starts collapsed
  const advPanel = document.getElementById('shortcut-advanced-panel');
  const advBtn = document.getElementById('btn-toggle-shortcut-advanced');
  if (advPanel) advPanel.classList.add('hidden');
  if (advBtn) advBtn.setAttribute('aria-expanded', 'false');

  if (_shortcutCloseTimer) { clearTimeout(_shortcutCloseTimer); _shortcutCloseTimer = null; }
  overlay.classList.remove('closing');
  // Show right away (animates in); accounts load in the background below.
  overlay.classList.remove('hidden');

  if (accountSelect) {
    accountSelect.innerHTML = '<option value="">Loading accounts…</option>';
    try {
      shortcutAccountsCache = await api.getAccounts().catch(() => []);
    } catch (_) {
      shortcutAccountsCache = [];
    }
    const activeAcc = shortcutAccountsCache.find(a => a.is_active);
    const activeText = activeAcc ? ` (Current: ${activeAcc.username})` : '';

    let html = `<option value="">Active / Last Used Account${activeText}</option>`;
    shortcutAccountsCache.forEach(acc => {
      const typeLabel = acc.account_type ? ` [${acc.account_type}]` : '';
      const activeMarker = acc.is_active ? ' ★' : '';
      html += `<option value="${acc.id}">${acc.username}${typeLabel}${activeMarker}</option>`;
    });
    accountSelect.innerHTML = html;
  }
}

let _shortcutCloseTimer = null;

function closeCreateShortcutModal() {
  const overlay = document.getElementById('create-shortcut-overlay');
  if (!overlay || overlay.classList.contains('hidden') || overlay.classList.contains('closing')) return;
  overlay.classList.add('closing');
  if (_shortcutCloseTimer) clearTimeout(_shortcutCloseTimer);
  _shortcutCloseTimer = setTimeout(() => {
    _shortcutCloseTimer = null;
    overlay.classList.add('hidden');
    overlay.classList.remove('closing');
  }, 210);
}

function initCreateShortcutModal() {
  const overlay = document.getElementById('create-shortcut-overlay');
  const closeBtn = document.getElementById('btn-close-shortcut-modal');
  const cancelBtn = document.getElementById('btn-shortcut-cancel');
  const confirmBtn = document.getElementById('btn-shortcut-confirm');

  closeBtn?.addEventListener('click', closeCreateShortcutModal);
  cancelBtn?.addEventListener('click', closeCreateShortcutModal);

  // Advanced Options: smooth height expand/collapse (Web Animations API, so
  // it isn't affected by the Linux transition restrictions).
  const advBtn = document.getElementById('btn-toggle-shortcut-advanced');
  const advPanel = document.getElementById('shortcut-advanced-panel');
  advBtn?.addEventListener('click', () => {
    if (!advPanel) return;
    const expanding = advBtn.getAttribute('aria-expanded') !== 'true';
    advBtn.setAttribute('aria-expanded', String(expanding));
    const reduce = (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      || document.documentElement.classList.contains('no-ui-animations');
    if (advPanel._anim) { advPanel._anim.cancel(); advPanel._anim = null; }
    if (expanding) {
      advPanel.classList.remove('hidden');
      if (reduce || !advPanel.animate) return;
      const h = advPanel.scrollHeight;
      advPanel._anim = advPanel.animate(
        [{ height: '0px', opacity: 0 }, { height: h + 'px', opacity: 1 }],
        { duration: 280, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }
      );
      advPanel._anim.onfinish = () => { advPanel._anim = null; };
    } else {
      if (reduce || !advPanel.animate) { advPanel.classList.add('hidden'); return; }
      const h = advPanel.offsetHeight;
      advPanel._anim = advPanel.animate(
        [{ height: h + 'px', opacity: 1 }, { height: '0px', opacity: 0 }],
        { duration: 200, easing: 'cubic-bezier(0.4, 0, 1, 1)' }
      );
      advPanel._anim.onfinish = () => { advPanel._anim = null; advPanel.classList.add('hidden'); };
    }
  });

  overlay?.addEventListener('click', (e) => {
    if (e.target === overlay) closeCreateShortcutModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay && !overlay.classList.contains('hidden')) {
      closeCreateShortcutModal();
    }
  });

  confirmBtn?.addEventListener('click', async () => {
    if (!selectedInstanceId) return;
    const nameInput = document.getElementById('shortcut-name-input');
    const accountSelect = document.getElementById('shortcut-account-select');
    const destDesktop = document.getElementById('shortcut-dest-desktop');
    const destAppMenu = document.getElementById('shortcut-dest-appmenu');
    const offlineToggle = document.getElementById('shortcut-offline-toggle');

    const shortcutName = (nameInput?.value || '').trim();
    if (!shortcutName) {
      showToast('Please provide a shortcut name', 'warning');
      nameInput?.focus();
      return;
    }

    const desktop = !!(destDesktop && destDesktop.checked);
    const appMenu = !!(destAppMenu && destAppMenu.checked);
    if (!desktop && !appMenu) {
      showToast('Please select at least one location (Desktop or Search / App Menu)', 'warning');
      return;
    }

    const accountId = accountSelect?.value || null;
    const offline = !!(offlineToggle && offlineToggle.checked);

    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Creating…';

    try {
      const msg = await api.createInstanceShortcut(
        selectedInstanceId,
        shortcutName,
        accountId,
        offline,
        desktop,
        appMenu
      );
      showToast(msg || 'Shortcut created successfully', 'success');
      closeCreateShortcutModal();
    } catch (err) {
      console.error('Failed to create shortcut:', err);
      showToast('Failed to create shortcut: ' + err, 'error');
    } finally {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Create Shortcut';
    }
  });
}

async function handleCliLaunch(args) {
  if (!args || !args.version_id) return;
  console.log('[CLI Launch] Shortcut requested launch of instance:', JSON.stringify(args));

  // The backend already checked its instance list (args.instance_found).
  // When it found the instance, hide the window right away (nothing to ask
  // the user). When it did NOT, keep the window up until we've re-checked,
  // so a launcher that must show a prompt is never hidden first.
  const backendFound = args.instance_found !== false;
  if (backendFound) {
    try { await api.hideMainWindow(); } catch (e) { console.warn('[CLI Launch] hideMainWindow failed:', e); }
    hideStartupSplashScreen(true);
  }

  // Make sure the instance list is loaded (frontend may still be starting up)
  let inst = getInstances().find(i => (args.instance_uid && i.id === args.instance_uid) || i.version_id === args.version_id);
  if (!inst) {
    console.warn('[CLI Launch] Instance not in frontend list yet — refreshing', args.version_id);
    try { await refreshInstances(); } catch (e) { console.warn('[CLI Launch] refreshInstances failed:', e); }
    inst = getInstances().find(i => (args.instance_uid && i.id === args.instance_uid) || i.version_id === args.version_id);
  }
  // Fallback: on-disk scan
  if (!inst) {
    try {
      await api.scanMinecraftVersions();
      await refreshInstances();
      inst = getInstances().find(i => (args.instance_uid && i.id === args.instance_uid) || i.version_id === args.version_id);
    } catch (e) { console.warn('[CLI Launch] disk scan failed:', e); }
  }

  // ── Instance does not exist: do NOT launch. Open the launcher and ask
  //    whether the dead shortcut should be deleted. ──
  if (!inst) {
    console.warn('[CLI Launch] Instance not found after refresh + scan — skipping launch, asking user about the shortcut:', args.version_id);
    hideStartupSplashScreen(true);
    try { await api.showMainWindow(); } catch (e) { console.warn('[CLI Launch] showMainWindow failed:', e); }
    const wantsDelete = await showConfirmDialog({
      type: 'delete',
      title: 'Instance not found',
      message: `We couldn't find the instance "${args.version_id}" this shortcut points to. It may have been deleted, renamed or moved. Do you want to delete the shortcut?`,
      confirmText: 'Delete Shortcut',
      isDanger: true,
    });
    if (wantsDelete) {
      try {
        const removed = await api.deleteInstanceShortcuts(args.version_id);
        console.log('[CLI Launch] Deleted', removed, 'shortcut file(s) for', args.version_id);
        showToast(removed > 0 ? 'Shortcut deleted' : 'No shortcut files were found to delete', removed > 0 ? 'success' : 'info');
      } catch (e) {
        console.error('[CLI Launch] Failed to delete shortcut:', e);
        showToast('Failed to delete shortcut: ' + e, 'error');
      }
    } else {
      console.log('[CLI Launch] User kept the shortcut for missing instance', args.version_id);
    }
    return;
  }
  console.log('[CLI Launch] Instance found, launching:', args.version_id);

  const instName = (inst && (inst.name || inst.version_id)) || args.version_id;
  const instLoader = (inst && inst.loader) || 'vanilla';
  const instMc = (inst && inst.minecraft_version) || '';

  // 4. Open the small simple status window (Mini Launcher)
  // NOTE: We MUST set up the mini-window-ready promise BEFORE creating the
  // WebviewWindow so we never miss the event if the window loads very quickly.
  let miniReadyResolve = null;
  const miniReadyPromise = new Promise((resolve) => { miniReadyResolve = resolve; });
  let miniReadyUnlisten = null;
  if (window.__TAURI__?.event?.listen) {
    miniReadyUnlisten = await window.__TAURI__.event.listen('mini-window-ready', (evt) => {
      if (!evt?.payload || evt.payload === args.version_id) {
        if (miniReadyUnlisten) { miniReadyUnlisten(); miniReadyUnlisten = null; }
        miniReadyResolve();
      }
    }).catch(() => null);
  }
  // Hard fallback: never block launch for more than 3 seconds
  setTimeout(() => miniReadyResolve(), 3000);

  let miniWin = null;
  let miniWinLabel = null;
  try {
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    miniWinLabel = 'launching-mini-' + String(args.version_id).replace(/[^a-zA-Z0-9_-]/g, '_');

    // Close existing if open
    const existing = await WebviewWindow.getByLabel(miniWinLabel).catch(() => null);
    if (existing) {
      await existing.close().catch(() => {});
    }

    const url = `launching.html?instance=${encodeURIComponent(args.version_id)}&name=${encodeURIComponent(instName)}&loader=${encodeURIComponent(instLoader)}&mc=${encodeURIComponent(instMc)}`;
    miniWin = new WebviewWindow(miniWinLabel, {
      url,
      title: 'Launching ' + instName,
      width: 360,
      height: 280,
      resizable: false,
      decorations: false,
      transparent: true,
      center: true,
      focus: true,
      alwaysOnTop: true,
    });
  } catch (winErr) {
    console.error('[CLI Launch] Failed to open mini launcher window:', winErr);
    miniReadyResolve(); // unblock if window failed to open
  }

  const closeMiniWin = () => {
    try { if (miniWin) miniWin.close().catch(() => {}); } catch (_) {}
    miniWin = null;
  };

  // Listen for game process start to close the mini window immediately
  let miniUnlistenStarted = null;
  let miniUnlistenChanged = null;
  if (window.__TAURI__?.event?.listen) {
    miniUnlistenStarted = await window.__TAURI__.event.listen('instance-process-started', (evt) => {
      if (evt && (evt.payload === args.version_id || !evt.payload)) {
        closeMiniWin();
        if (miniUnlistenStarted) { miniUnlistenStarted(); miniUnlistenStarted = null; }
        if (miniUnlistenChanged) { miniUnlistenChanged(); miniUnlistenChanged = null; }
      }
    }).catch(() => null);

    miniUnlistenChanged = await window.__TAURI__.event.listen('running-instances-changed', async () => {
      try {
        const running = await window.__TAURI__.core.invoke('get_running_instances').catch(() => []);
        const inst2 = Array.isArray(running) ? running.find(r => r.version_id === args.version_id) : null;
        if (inst2 && inst2.running && inst2.pid) {
          closeMiniWin();
          if (miniUnlistenStarted) { miniUnlistenStarted(); miniUnlistenStarted = null; }
          if (miniUnlistenChanged) { miniUnlistenChanged(); miniUnlistenChanged = null; }
        }
      } catch (_) {}
    }).catch(() => null);
  }

  // 5. Select the instance in the UI model
  selectInstance(args.version_id);

  // 6. Select account if specified
  if (args.account_id) {
    try {
      await api.setActiveAccount(args.account_id);
      await refreshAccountUI().catch(() => {});
    } catch (e) {
      console.warn('[CLI Launch] Failed to switch account:', e);
    }
  }

  // 7. Wait for launching.js to signal it has registered all its listeners.
  //    The promise was created BEFORE the window so no event can be missed.
  if (miniWin) {
    await miniReadyPromise;
  }

  // 8. Launch game
  try {
    await api.launchGame(args.version_id, args.offline ? true : undefined);
    // Fallback: if the process-started event was not received, close the mini window shortly after
    setTimeout(() => { closeMiniWin(); }, 3200);
  } catch (launchErr) {
    console.error('[CLI Launch] Game launch error:', launchErr);
    if (window.__TAURI__?.event?.emit) {
      window.__TAURI__.event.emit('launch-failed', String(launchErr)).catch(() => {});
    }
    // Give the mini window a moment to show the error before cleaning up listeners
    setTimeout(() => {
      if (miniUnlistenStarted) { miniUnlistenStarted(); miniUnlistenStarted = null; }
      if (miniUnlistenChanged) { miniUnlistenChanged(); miniUnlistenChanged = null; }
    }, 5000);
  }
}

let defaultMcDirCache = null;
async function initInstanceDirField(folderOptions = null) {
  const dirDefaultRadio = document.getElementById('inst-dir-default');
  const dirSeparatedRadio = document.getElementById('inst-dir-separated');
  const dirCustomRadio = document.getElementById('inst-dir-custom');
  const dirPathRow = document.getElementById('inst-dir-path-row');
  const dirPathInput = document.getElementById('inst-dir-path');
  const defaultLabel = document.getElementById('inst-dir-default-path');
  const dirSeparatedCard = document.getElementById('dir-opt-separated-card');
  const dirDefaultCard = document.getElementById('dir-opt-default-card');
  const dirCustomCard = document.getElementById('dir-opt-custom-card');
  if (!dirDefaultRadio) return;

  const hasExistingInstances = getInstances().length > 0;
  let useShared = !hasExistingInstances;
  let useIsolated = hasExistingInstances;
  let useCustom = false;
  let customPath = '';

  if (folderOptions && folderOptions.folderType) {
    useShared = folderOptions.folderType === 'shared';
    useIsolated = folderOptions.folderType === 'isolated';
    useCustom = folderOptions.folderType === 'custom';
    customPath = folderOptions.customPath || '';
  }

  dirDefaultRadio.checked = useShared;
  if (dirSeparatedRadio) dirSeparatedRadio.checked = useIsolated;
  dirCustomRadio.checked = useCustom;
  if (dirPathRow) dirPathRow.classList.toggle('hidden', !useCustom);
  if (dirPathInput) dirPathInput.value = customPath;

  if (dirSeparatedCard) dirSeparatedCard.classList.toggle('active', useIsolated);
  if (dirDefaultCard) dirDefaultCard.classList.toggle('active', useShared);
  if (dirCustomCard) dirCustomCard.classList.toggle('active', useCustom);

  try {
    if (!defaultMcDirCache) defaultMcDirCache = await api.getDefaultMcDir();
    if (defaultLabel) defaultLabel.textContent = defaultMcDirCache;
  } catch (e) {
    if (defaultLabel) defaultLabel.textContent = '~/.minecraft';
  }
}

let mcVersionsLoaded = false;
let mcVersionsCache = null; // cached raw manifest list so multiple selects don't refetch

// Fetch which Minecraft versions are already downloaded for *some* instance
// (any loader/directory). This reads only in-memory state on the backend —
// no network call — so it resolves near-instantly, even with no internet.
async function getCachedMcVersionSet() {
  try {
    const cached = await api.getCachedVersions();
    return new Set((cached || []).map(c => c.minecraft_version));
  } catch (e) {
    console.error('Error fetching cached versions:', e);
    return new Set();
  }
}

// Render a version <select>'s options, splitting already-downloaded
// versions into their own group at the top and visually marking them
// (checkmark + accent color) so they're easy to tell apart from versions
// that still need to be downloaded.
function renderMcVersionOptions(sel, versionList, cachedSet, selectedValue) {
  sel.innerHTML = '';
  const seen = new Set();

  const downloadedGroup = document.createElement('optgroup');
  downloadedGroup.label = '✓ Already Downloaded';
  const remainingGroup = document.createElement('optgroup');
  remainingGroup.label = 'Available to Download';

  const makeOption = (id, isCached) => {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = isCached ? `✓ ${id}` : id;
    if (isCached) {
      opt.style.color = 'var(--accent, #6ee7b7)';
      opt.style.fontWeight = '600';
    }
    return opt;
  };

  versionList.forEach(v => {
    if (seen.has(v.id)) return;
    seen.add(v.id);
    const isCached = cachedSet.has(v.id);
    (isCached ? downloadedGroup : remainingGroup).appendChild(makeOption(v.id, isCached));
  });

  // Cached versions might not be in the (possibly not-yet-loaded, or
  // release-filtered) manifest list — e.g. a snapshot, or before the
  // network fetch has completed. Show them regardless.
  cachedSet.forEach(id => {
    if (!seen.has(id)) {
      seen.add(id);
      downloadedGroup.appendChild(makeOption(id, true));
    }
  });

  if (downloadedGroup.childElementCount) sel.appendChild(downloadedGroup);
  if (remainingGroup.childElementCount) sel.appendChild(remainingGroup);
  if (selectedValue && seen.has(selectedValue)) sel.value = selectedValue;
}

async function loadMcVersions(selectEl, selectedValue, attempt = 0) {
  const sel = selectEl || document.getElementById('inst-mc-version');
  const reqId = String((Number(sel.dataset.mcReq) || 0) + 1);
  sel.dataset.mcReq = reqId;
  const stale = () => sel.dataset.mcReq !== reqId;

  // Step 1 — show already-downloaded versions immediately. This needs no
  // network round trip, so it renders right away (and still works with no
  // internet connection at all).
  const cachedSet = await getCachedMcVersionSet();
  if (stale()) return;
  if (!mcVersionsCache) {
    if (cachedSet.size > 0) {
      renderMcVersionOptions(sel, [], cachedSet, selectedValue);
      setSelectStatus(sel, '⟳ Fetching more versions…', 'Fetching…');
    } else {
      sel.innerHTML = '<option>Fetching versions…</option>';
    }
  } else if (attempt === 0) {
    // already have the list in memory; rendered below without a fetch
  }

  // Step 2 — fetch (or reuse) the full Mojang manifest and merge it in,
  // still keeping the downloaded ones marked and grouped at the top.
  try {
    let versionList = mcVersionsCache;
    if (!versionList) {
      const data = await api.getAvailableVersions();
      if (Array.isArray(data)) {
        versionList = data;
      } else if (data && Array.isArray(data.versions)) {
        versionList = data.versions;
      } else {
        versionList = [];
      }
      if (versionList.length === 0) throw new Error('empty version list');
      mcVersionsCache = versionList;
    }
    if (stale()) return;

    const releases = versionList.filter(v => v.type === 'release' || !v.type);
    const listToRender = (releases.length > 0 ? releases : versionList).slice(0, 100);

    // If we're pre-selecting a version (e.g. editing an existing instance)
    // that isn't in the trimmed/release list (an old snapshot, for
    // example), add it so the select doesn't silently jump to a different
    // version than what's actually installed.
    const wanted = (sel.value && isLikelyMcVersion(sel.value) && attempt > 0) ? sel.value : selectedValue;
    if (wanted && isLikelyMcVersion(wanted) && !listToRender.some(v => v.id === wanted) && !cachedSet.has(wanted)) {
      listToRender.unshift({ id: wanted });
    }

    renderMcVersionOptions(sel, listToRender, cachedSet, wanted);
    mcVersionsLoaded = true;
    sel.dispatchEvent(new Event('change'));
  } catch (e) {
    console.error('Error fetching Minecraft versions:', e);
    if (stale()) return;
    const keep = (sel.value && isLikelyMcVersion(sel.value)) ? sel.value : selectedValue;
    const retrying = scheduleDropdownRetry(sel, attempt, stale, (n) => {
      loadMcVersions(sel, keep, n);
    });
    if (cachedSet.size === 0) {
      sel.innerHTML = retrying
        ? '<option>⚠ Couldn\'t fetch versions — retrying…</option>'
        : '<option>⚠ Failed to load versions (check your connection)</option>';
      if (!retrying) {
        showToast('Could not load the Minecraft version list', 'error', null,
          [{ label: 'Retry', onClick: () => loadMcVersions(sel, selectedValue) }]);
      }
    } else {
      setSelectStatus(
        sel,
        retrying ? '⚠ Couldn\'t fetch versions — retrying…' : '⚠ Offline — showing downloaded versions only',
        retrying ? 'Retrying…' : null
      );
      if (!retrying) {
        showToast('Could not reach the version list — showing already-downloaded versions only', 'error', null,
          [{ label: 'Retry', onClick: () => loadMcVersions(sel, selectedValue) }]);
      }
    }
  }
}


// ── Loader version dropdown ────────────────────────────────────────────────
// Same idea as the Minecraft version dropdown: "Latest (Recommended)" is the
// default, already-downloaded loader versions are grouped at the top with a
// checkmark, and the rest come from the network. Works offline: the list is
// remembered in localStorage and merged with installed instances' versions.
const loaderVersionsMemCache = new Map();
const LOADER_VERSIONS_LS_KEY = 'loaderVersionsCache.v1';

function loaderVersionsLsGet(key) {
  try {
    const all = JSON.parse(localStorage.getItem(LOADER_VERSIONS_LS_KEY) || '{}');
    return Array.isArray(all[key]) ? all[key] : null;
  } catch (_) { return null; }
}
function loaderVersionsLsSet(key, list) {
  try {
    const all = JSON.parse(localStorage.getItem(LOADER_VERSIONS_LS_KEY) || '{}');
    all[key] = list;
    localStorage.setItem(LOADER_VERSIONS_LS_KEY, JSON.stringify(all));
  } catch (_) {}
}


// ── Dropdown status + auto-retry helpers ───────────────────────────────────
// Shows a disabled status row at the top of the list and tags the currently
// selected entry (so it's visible while the dropdown is closed too).
function setSelectStatus(sel, text, suffix) {
  if (!sel) return;
  const keep = sel.value;
  sel.querySelectorAll('option[data-status]').forEach(o => o.remove());
  sel.querySelectorAll('option[data-base-text]').forEach(o => {
    o.textContent = o.dataset.baseText;
    delete o.dataset.baseText;
  });
  if (!text) return;
  const note = document.createElement('option');
  note.disabled = true;
  note.dataset.status = '1';
  note.textContent = text;
  sel.insertBefore(note, sel.firstChild);
  sel.value = keep;
  const cur = sel.options[sel.selectedIndex];
  if (cur && !cur.disabled && suffix) {
    cur.dataset.baseText = cur.textContent;
    cur.textContent = `${cur.textContent} · ${suffix}`;
  }
}

const AUTO_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

// Run `fn` again after a backoff delay unless the dropdown went stale, was
// hidden (overlay closed) or removed. Also retries right away when the
// network comes back.
function scheduleDropdownRetry(sel, attempt, isStale, fn) {
  if (!sel || attempt >= AUTO_RETRY_DELAYS_MS.length) return false;
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    window.removeEventListener('online', run);
    if (isStale() || !sel.isConnected || sel.offsetParent === null) return;
    fn(attempt + 1);
  };
  const timer = setTimeout(run, AUTO_RETRY_DELAYS_MS[attempt]);
  window.addEventListener('online', run);
  return true;
}

function normalizeLoaderVersionValue(v) {
  const t = (v || '').trim();
  return (!t || t.toLowerCase() === 'latest') ? 'latest' : t;
}

function renderLoaderVersionOptions(sel, versions, downloadedSet, selectedValue, statusNote) {
  const want = normalizeLoaderVersionValue(selectedValue);
  sel.innerHTML = '';

  const latestOpt = document.createElement('option');
  latestOpt.value = 'latest';
  latestOpt.textContent = 'Latest (Recommended)';
  sel.appendChild(latestOpt);

  const downloadedGroup = document.createElement('optgroup');
  downloadedGroup.label = '✓ Already Downloaded';
  const remainingGroup = document.createElement('optgroup');
  remainingGroup.label = 'Available to Download';
  const seen = new Set(['latest']);

  const makeOption = (id, isCached) => {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = isCached ? `✓ ${id}` : id;
    if (isCached) {
      opt.style.color = 'var(--accent, #6ee7b7)';
      opt.style.fontWeight = '600';
    }
    return opt;
  };

  (versions || []).forEach(id => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const isCached = downloadedSet.has(id);
    (isCached ? downloadedGroup : remainingGroup).appendChild(makeOption(id, isCached));
  });
  downloadedSet.forEach(id => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    downloadedGroup.appendChild(makeOption(id, true));
  });
  // Keep a pinned version selectable even if it isn't in the list (e.g.
  // offline, or an older build that dropped out of the metadata).
  if (want !== 'latest' && !seen.has(want)) {
    seen.add(want);
    remainingGroup.insertBefore(makeOption(want, false), remainingGroup.firstChild);
  }

  if (downloadedGroup.childElementCount) sel.appendChild(downloadedGroup);
  if (remainingGroup.childElementCount) sel.appendChild(remainingGroup);
  sel.value = seen.has(want) ? want : 'latest';
}

async function loadLoaderVersions(selectEl, loader, mcVersion, selectedValue, attempt = 0) {
  const sel = selectEl;
  if (!sel) return;
  const l = (loader || '').toLowerCase();
  const mc = (mcVersion || '').trim();
  const reqId = String((Number(sel.dataset.reqId) || 0) + 1);
  sel.dataset.reqId = reqId;
  const stale = () => sel.dataset.reqId !== reqId;

  if (!l || l === 'vanilla' || l === 'unknown' || !mc || !isLikelyMcVersion(mc)) {
    renderLoaderVersionOptions(sel, [], new Set(), selectedValue);
    return;
  }

  const key = `${l}|${mc}`;

  // Step 1 — instant, no network: installed versions + last known list.
  const downloaded = new Set();
  try {
    const cached = await api.getCachedVersions();
    (cached || []).forEach(c => {
      if ((c.loader || '').toLowerCase() === l && c.minecraft_version === mc) {
        const v = (c.loader_version || '').trim();
        if (v && v.toLowerCase() !== 'latest') downloaded.add(v);
      }
    });
  } catch (_) {}
  if (stale()) return;
  const remembered = loaderVersionsMemCache.get(key) || loaderVersionsLsGet(key) || [];
  renderLoaderVersionOptions(sel, remembered, downloaded, selectedValue);

  if (loaderVersionsMemCache.has(key)) return;

  // Step 2 — refresh from the network, with a visible status; retry on failure.
  setSelectStatus(sel, '⟳ Fetching loader versions…', 'Fetching…');
  try {
    const list = await api.getLoaderVersions(l, mc);
    if (!Array.isArray(list)) throw new Error('bad response');
    loaderVersionsMemCache.set(key, list);
    loaderVersionsLsSet(key, list);
    if (stale()) return;
    // Keep whatever the user picked in the meantime.
    const current = sel.value && sel.value !== 'latest' ? sel.value : selectedValue;
    renderLoaderVersionOptions(sel, list, downloaded, current);
    if (list.length === 0) setSelectStatus(sel, 'No loader versions found for this Minecraft version', null);
  } catch (e) {
    console.warn('Could not fetch loader versions (offline?):', e);
    if (stale()) return;
    const retrying = scheduleDropdownRetry(sel, attempt, stale, (n) => {
      loadLoaderVersions(sel, l, mc, sel.value, n);
    });
    setSelectStatus(
      sel,
      retrying ? '⚠ Couldn\'t fetch versions — retrying…' : '⚠ Offline — showing saved versions',
      retrying ? 'Retrying…' : null
    );
  }
}

function confirmZlibIfConflict(loader) {
  return new Promise(async (resolve) => {
    const l = (loader || '').toLowerCase();
    if (l !== 'forge' && l !== 'neoforge') {
      return resolve(true);
    }
    try {
      if (localStorage.getItem('zlibWarningSuppressed') === '1') {
        return resolve(true);
      }
    } catch (_) {}
    try {
      const res = await api.checkLinuxZlibConflict();
      if (!res || !res.has_conflict) {
        return resolve(true);
      }
    } catch {
      return resolve(true);
    }

    const overlay = document.getElementById('zlib-warning-overlay');
    if (!overlay) return resolve(true);
    // #app is `z-index:1; isolation:isolate`, so anything inside it can never
    // rise above the Downloads drawer (a direct child of <body>, z-index 920).
    // Re-parent this overlay to <body> so its own z-index (10200) applies
    // against the drawer and it opens on top of it.
    if (overlay.parentElement !== document.body) document.body.appendChild(overlay);

    const close = () => {
      overlay.classList.add('hidden');
      cleanup();
    };

    const handleProceed = () => {
      try {
        if (document.getElementById('zlib-warning-dont-show')?.checked) {
          localStorage.setItem('zlibWarningSuppressed', '1');
        }
      } catch (_) {}
      close();
      resolve(true);
    };

    const handleCancel = () => {
      close();
      resolve(false);
    };

    const autoBtn = document.getElementById('btn-zlib-warning-autoinstall');
    const handleAutoInstall = async () => {
      if (autoBtn) {
        autoBtn.disabled = true;
        autoBtn.textContent = 'Installing…';
      }
      showToast('Authenticating with system to install standard zlib…', 'info');
      try {
        await api.installLinuxPackage('zlib');
        showToast('Standard zlib installed successfully!', 'success');
        close();
        resolve(true);
      } catch (err) {
        showToast(String(err), 'error');
        if (autoBtn) {
          autoBtn.disabled = false;
          autoBtn.innerHTML = `
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
            </svg>
            Install for Me
          `;
        }
      }
    };

    const cleanup = () => {
      document.getElementById('btn-close-zlib-warning')?.removeEventListener('click', handleCancel);
      document.getElementById('btn-zlib-warning-cancel')?.removeEventListener('click', handleCancel);
      document.getElementById('btn-zlib-warning-proceed')?.removeEventListener('click', handleProceed);
      autoBtn?.removeEventListener('click', handleAutoInstall);
    };

    document.getElementById('btn-close-zlib-warning')?.addEventListener('click', handleCancel);
    document.getElementById('btn-zlib-warning-cancel')?.addEventListener('click', handleCancel);
    document.getElementById('btn-zlib-warning-proceed')?.addEventListener('click', handleProceed);
    autoBtn?.addEventListener('click', handleAutoInstall);

    overlay.querySelectorAll('.btn-copy-zlib-cmd').forEach(btn => {
      btn.onclick = () => {
        const cmd = btn.dataset.cmd;
        if (cmd) {
          navigator.clipboard.writeText(cmd).then(() => {
            showToast('Copied command to clipboard!', 'info');
          });
        }
      };
    });

    overlay.classList.remove('hidden');
  });
}

function showXrandrWarningModal(onRetry) {
  const overlay = document.getElementById('xrandr-warning-overlay');
  if (!overlay) return;

  const close = () => {
    overlay.classList.add('hidden');
    cleanup();
  };

  const autoBtn = document.getElementById('btn-xrandr-warning-autoinstall');
  const handleAutoInstall = async () => {
    if (autoBtn) {
      autoBtn.disabled = true;
      autoBtn.textContent = 'Installing…';
    }
    showToast('Authenticating with system to install xrandr…', 'info');
    try {
      await api.installLinuxPackage('xrandr');
      showToast('xrandr installed successfully!', 'success');
      close();
      if (typeof onRetry === 'function') onRetry();
    } catch (err) {
      showToast(String(err), 'error');
      if (autoBtn) {
        autoBtn.disabled = false;
        autoBtn.innerHTML = `
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
          </svg>
          Install for Me
        `;
      }
    }
  };

  const cleanup = () => {
    document.getElementById('btn-close-xrandr-warning')?.removeEventListener('click', close);
    document.getElementById('btn-xrandr-warning-cancel')?.removeEventListener('click', close);
    autoBtn?.removeEventListener('click', handleAutoInstall);
  };

  document.getElementById('btn-close-xrandr-warning')?.addEventListener('click', close);
  document.getElementById('btn-xrandr-warning-cancel')?.addEventListener('click', close);
  autoBtn?.addEventListener('click', handleAutoInstall);

  overlay.querySelectorAll('.btn-copy-xrandr-cmd').forEach(btn => {
    btn.onclick = () => {
      const cmd = btn.dataset.cmd;
      if (cmd) {
        navigator.clipboard.writeText(cmd).then(() => {
          showToast('Copied command to clipboard!', 'info');
        });
      }
    };
  });

  overlay.classList.remove('hidden');
}

// ══════════════════════════════════════════════════════════════════
// MODS
// ══════════════════════════════════════════════════════════════════
async function loadModInstances() {
  if (!settings) settings = await api.getSettings();
  const sel = document.getElementById('mods-instance-select');
  if (!sel) return;
  const instances = getInstances();
  const desiredInstance = selectedInstanceId;
  sel.innerHTML = '<option value="">Select an instance…</option>';
  instances.forEach(inst => {
    const opt = document.createElement('option');
    opt.value = inst.version_id;
    opt.textContent = inst.name || inst.version_id;
    if (inst.version_id === desiredInstance) opt.selected = true;
    sel.appendChild(opt);
  });
}

// How often the mods list quietly refreshes itself while the Mods tab is
// open (replaces the old manual Refresh button).
const MODS_AUTO_REFRESH_MS = 20000;

// Which installed mods currently have an update available, keyed by the
// mod's file path — for the directory currently shown in the Mods tab.
// Populated by "Check Updates" / "Update All" (and the launch-time
// background check) and consumed by buildModCard to show/hide the per-mod
// green Update button.
let modUpdateInfo = new Map();
// Same info, but kept per-instance (keyed by version_id, not directory —
// two instances can point at the same mods folder yet want different
// loader/game-version, so keying by directory alone let one instance's
// results leak into another's) so switching the "Targeted Instance"
// dropdown (or the background launch check finishing later) doesn't lose
// what's already been found for other instances.
let modUpdateInfoByDir = new Map();

// Cache key for `modUpdateInfoByDir`: instance-scoped when we have a
// tracked instance (so two instances sharing a mods folder never see each
// other's results), falling back to the raw directory for the untracked
// "no instance selected" case.
function modsCacheKey(instance, directory, type) {
  const t = type || activeContentType;
  return (instance && instance.version_id ? `inst:${instance.version_id}` : `dir:${directory}`) + `:${t}`;
}
// True while a Check Updates / Update All pass (manual or the automatic
// one run at launch) is in flight — Update All is disabled meanwhile so it
// can't race a check that hasn't finished yet.
let modsUpdateCheckBusy = false;

function setUpdateButtonsBusy(busy) {
  modsUpdateCheckBusy = busy;
  const checkBtn = document.getElementById('btn-check-updates');
  if (checkBtn) checkBtn.disabled = busy;
  refreshUpdateAllButton();
  updateDeleteSelectedState();
}

// Pending updates for the current grid, minus anything the modpack itself
// manages (those cards have no Update button and shouldn't be touched).
function isModpackManagedPath(path) {
  const list = currentModpackInfo && currentModpackInfo.mods ? currentModpackInfo.mods : [];
  if (!list.length) return false;
  let base = String(path || '').split(/[/\\]/).pop().toLowerCase();
  if (base.endsWith('.disabled')) base = base.slice(0, -9);
  return list.some(m => {
    let b = String(m).split(/[/\\]/).pop().toLowerCase();
    if (b.endsWith('.disabled')) b = b.slice(0, -9);
    return b === base;
  });
}

function getPendingUpdates() {
  const out = [];
  for (const [path, info] of modUpdateInfo) {
    if (info && info.file && !isModpackManagedPath(path)) out.push(info);
  }
  return out;
}

function refreshUpdateAllButton() {
  const btn = document.getElementById('btn-update-all');
  if (!btn) return;
  const n = getPendingUpdates().length;
  btn.disabled = modsUpdateCheckBusy || n === 0;
  btn.classList.toggle('has-updates', n > 0);
  if (modsUpdateAllRunning) return; // keep the spinner label while running
  btn.textContent = n > 0 ? `⬆ Update All (${n})` : '⬆ Update All';
}

let modsUpdateAllRunning = false;
function setUpdateAllRunning(on, total) {
  modsUpdateAllRunning = on;
  const btn = document.getElementById('btn-update-all');
  if (!btn) return;
  btn.classList.toggle('is-downloading', on);
  if (on) btn.innerHTML = `<span class="mini-spinner"></span> Updating${total ? ' ' + total : ''}…`;
  else refreshUpdateAllButton();
}

// Spinner/glow on a single card's Update button while its file downloads.
function setCardUpdating(path, on) {
  const grid = document.getElementById('mods-grid');
  if (!grid) return;
  for (const card of grid.querySelectorAll('.mod-card')) {
    if (card.dataset.path !== path) continue;
    const b = card.querySelector('.btn-update-mod');
    if (!b) return;
    b.classList.toggle('is-downloading', on);
    b.disabled = on;
    b.innerHTML = on ? '<span class="mini-spinner"></span>' : DOWNLOAD_ICON_SVG;
    return;
  }
}

// Downloads every update in `ups` (concurrently, per the user's download
// setting) into one download card, removes the replaced jars, and returns
// how many succeeded. Does NOT reload the grid — callers do that once.
async function runUpdateAll(ups, dlId, type = activeContentType) {
  const directory = getModsTargetDirectory();
  const list = (ups || []).filter(u => u && u.file && u.mod && !isModpackManagedPath(u.mod.path));
  let done = 0;
  const cancelled = () => dlId && dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId);
  await runWithConcurrency(list, getDownloadConcurrency(), async (u) => {
    if (cancelled()) return;
    const label = u.mod.name || u.mod.file_name || u.file.filename;
    setCardUpdating(u.mod.path, true);
    try {
      if (dlId && dlWidgetGeneric) dlWidgetGeneric.update(dlId, undefined, `Updating ${label}…`);
      await trackedDiscoverDownload(directory, projectTypeForContentType(type), u.file.url, u.file.filename, dlId);
      await deleteOldModFileIfReplaced(directory, u.mod.path, u.file.filename);
      modUpdateInfo.delete(u.mod.path);
      done++;
    } catch (e) {
      console.error('Update failed for', label, e);
      setCardUpdating(u.mod.path, false);
    }
  });
  return done;
}

// Brings the mods grid in line with `items` WITHOUT wiping it: cards whose
// file/state didn't change stay in the DOM untouched, changed ones are
// swapped in place (no fade-in), new ones are added, missing ones removed.
// This is what stops the whole list from flashing after a single update.
function reconcileModCards(grid, items, directory, type, preservedIcons) {
  const existing = new Map();
  grid.querySelectorAll('.mod-card').forEach(c => existing.set(c.dataset.path, c));
  Array.from(grid.children).forEach(el => { if (!el.classList.contains('mod-card')) el.remove(); });

  const wanted = [];
  items.forEach((item, index) => {
    const sig = `${item.enabled ? 1 : 0}|${item.version || ''}`;
    let card = existing.get(item.path);
    if (card && card._reconSig === sig) {
      existing.delete(item.path);
      card._mod = item;
    } else {
      if (card) existing.delete(item.path);
      card = createVirtualModCard(item, directory, preservedIcons.get(item.path), type, index);
      card._hasEverRendered = true;
    }
    wanted.push(card);
  });
  existing.forEach(c => { if (modVirtualObserver) modVirtualObserver.unobserve(c); c.remove(); });
  wanted.forEach((card, i) => {
    if (grid.children[i] !== card) grid.insertBefore(card, grid.children[i] || null);
  });
}



// Runs the update check for one instance's mod directory and stores the
// result, refreshing the on-card Update buttons in place if that directory
// happens to be the one currently shown in the Mods tab.
async function checkUpdatesForDirectory(directory, instance, type = activeContentType) {
  const up = await checkUpdatesForContent(directory, instance, type);
  const map = new Map();
  for (const u of up) {
    if (u.mod && u.mod.path) map.set(u.mod.path, u);
  }
  const key = modsCacheKey(instance, directory, type);
  modUpdateInfoByDir.set(key, map);
  if (type === activeContentType && modsCacheKey(getModsTargetInstance(), getModsTargetDirectory(), type) === key) {
    modUpdateInfo = map;
    refreshUpdateButtonsOnVisibleCards();
  }
  return up;
}

function refreshUpdateButtonsOnVisibleCards() {
  const grid = document.getElementById('mods-grid');
  if (!grid) return;
  grid.querySelectorAll('.mod-card').forEach(card => {
    const btn = card.querySelector('.btn-update-mod');
    const hasUpdate = modUpdateInfo.has(card.dataset.path);
    if (btn) btn.classList.toggle('has-update', hasUpdate);
    card.classList.toggle('mod-update-glow', hasUpdate);
  });
  refreshUpdateAllButton();
  updateDeleteSelectedState();
}

// Checks mod updates for the currently selected/targeted instance only —
// not every configured instance. Runs automatically at launch and whenever
// the selected instance changes. Update All / Check Updates stay disabled
// for the run so nothing tries to update before the check has finished.
// This is the *automatic* check (as opposed to the manual "Check Updates"
// button, which has its own toasts) — it stays quiet while running and
// only speaks up if it actually finds something, so it doesn't nag with a
// "Checking…" / "No updates found" toast every time an instance is picked
// or the app starts. The "found updates" notification itself can be turned
// off entirely via Settings > Behavior.
async function checkSelectedInstanceForUpdates() {
  if (modsUpdateCheckBusy) return;
  if (!['mod', 'resourcepack', 'shaderpack'].includes(activeContentType)) return;
  const target = getModsTargetInstance();
  const directory = getModsTargetDirectory();
  if (!directory) return;
  setUpdateButtonsBusy(true);
  try {
    const up = await checkUpdatesForDirectory(directory, target);
    if (up.length > 0 && (!settings || settings.notify_on_auto_mod_updates !== false)) {
      const unit = activeContentType === 'shaderpack' ? 'shader pack' : activeContentType === 'resourcepack' ? 'resource pack' : 'mod';
      showToast(`${up.length} ${unit} update${up.length === 1 ? '' : 's'} available`, 'info');
    }
  } catch (e) {
    console.error('Update check failed for', (target && (target.name || target.version_id)) || directory, e);
  } finally {
    setUpdateButtonsBusy(false);
  }
}

// Cache of resolved mod icon URLs, keyed by the mod jar's SHA-1 hash (same
// identity Modrinth itself uses), so we don't re-hit Modrinth for every mod
// on every refresh. `url: null` means "looked it up, nothing found" (still
// cached, so we don't keep retrying a genuine miss forever).
// Bumped to v3: previously this was keyed by normalized mod *name* and
// resolved via a fuzzy text search, which is exactly what let mods like
// Cloth Config end up with no icon — the search didn't reliably land on the
// right Modrinth project (or any project) for every display name. Keying by
// hash and resolving through Modrinth's /version_files endpoint (the same
// method the Java client's ModUpdateService uses) is an exact match instead.
let modIconCache = {};
try { modIconCache = JSON.parse(localStorage.getItem('zerolauncher-mod-icon-cache-v3') || '{}'); } catch { modIconCache = {}; }
// On each startup: purge any null-miss entries so icons get a fresh lookup.
// Stale misses (network error, Modrinth down, or from the broken observer
// that never loaded icons) would otherwise block retries for 6 hours.
{
  let modIconCacheDirty = false;
  for (const hash of Object.keys(modIconCache)) {
    const entry = modIconCache[hash];
    if (entry && typeof entry === 'object' && !entry.url) {
      delete modIconCache[hash];
      modIconCacheDirty = true;
    }
  }
  if (modIconCacheDirty) {
    try { localStorage.setItem('zerolauncher-mod-icon-cache-v3', JSON.stringify(modIconCache)); } catch { /* ignore */ }
  }
}
function saveModIconCache() {
  try { localStorage.setItem('zerolauncher-mod-icon-cache-v3', JSON.stringify(modIconCache)); } catch { /* ignore */ }
}

// Cache of Modrinth project metadata (currently just icon_url), keyed by
// project ID. Several installed mod jars can resolve to the same project
// (e.g. across Minecraft versions), so this avoids re-fetching identical
// project data once any one of them has been looked up — mirrors the Java
// client's ModMetadataCache.
let projectIconCache = {};
try { projectIconCache = JSON.parse(localStorage.getItem('zerolauncher-project-icon-cache-v1') || '{}'); } catch { projectIconCache = {}; }
// Purge null project icon entries on startup too — same reasoning as above.
{
  let projCacheDirty = false;
  for (const id of Object.keys(projectIconCache)) {
    if (projectIconCache[id] === null) {
      delete projectIconCache[id];
      projCacheDirty = true;
    }
  }
  if (projCacheDirty) {
    try { localStorage.setItem('zerolauncher-project-icon-cache-v1', JSON.stringify(projectIconCache)); } catch { /* ignore */ }
  }
}
function saveProjectIconCache() {
  try { localStorage.setItem('zerolauncher-project-icon-cache-v1', JSON.stringify(projectIconCache)); } catch { /* ignore */ }
}

async function applyModIcon(iconEl, url) {
  if (!iconEl || !iconEl.isConnected) return;
  iconEl.classList.remove('loading');
  let src = url;
  // Same method as the Java client's ModIconCache: persist the icon's raw
  // bytes to disk once (keyed by a hash of the URL) so every later render
  // reads a local file instead of the browser hitting the network via
  // <img src> again — that on-disk persistence (not just caching the
  // resolved URL, which is all this used to do) is what actually stops
  // icons from going missing/flaky: a previously-loaded icon now always has
  // a local copy to render from, even if Modrinth is slow or rate-limiting.
  try {
    const localPath = await api.cacheModIcon(url);
    if (localPath) {
      const convert = window.__TAURI__.core.convertFileSrc;
      src = convert ? convert(localPath) : url;
    }
  } catch (e) {
    // Disk-cache round trip failed (e.g. first-ever fetch of this icon
    // failed) — fall back to the remote URL so it can still show this once.
  }
  if (!iconEl.isConnected) return;
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  // If the icon fails to load from the local cache protocol, fallback to the remote URL first
  // before falling back to the placeholder glyph.
  img.addEventListener('error', () => {
    if (!iconEl.isConnected) return;
    if (img.src !== url) {
      img.src = url;
    } else {
      iconEl.innerHTML = ICON_UNKNOWN_SVG;
      iconEl.classList.add('icon-fallback');
    }
  });
  img.src = src;
  iconEl.innerHTML = '';
  iconEl.appendChild(img);
}

// A miss (no icon found) is cached too, so we don't keep re-querying for
// mods Modrinth genuinely doesn't have — but only for a while. Without a
// TTL, a transient failure (rate limit, network hiccup handled as a "miss")
// would get cached as a permanent miss and that mod's icon would never
// load again, which is the "some images never/eventually stop loading" bug.
const MOD_ICON_MISS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// Modrinth's /version_files endpoint accepts a batch of hashes in one call —
// chunk large mod lists so a single request body/response doesn't get huge.
const MOD_HASH_BATCH_SIZE = 200;

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Icon lookups used to fire one fuzzy Modrinth text search per mod card,
// which is both slow (one request per mod, throttled/staggered to avoid
// rate limits) and unreliable (a name-based search doesn't always land on
// the right project — or any project — which is exactly why some mods,
// like Cloth Config, ended up with no icon at all).
//
// Same method as the Java client's ModUpdateService.identifyMods /
// fetchProjectNames: batch-identify every queued mod by the exact SHA-1
// hash of its jar (via /version_files), then batch-fetch icon/title/
// description for the resulting project IDs (via /projects?ids=). Both
// calls cover the whole mods list in one or two round trips instead of one
// request per mod, and hash matching is exact instead of fuzzy.
let modIconQueue = [];
let modIconFlushScheduled = false;

function scheduleIconResolve(mod, iconEl) {
  modIconQueue.push({ mod, iconEl });
  if (!modIconFlushScheduled) {
    modIconFlushScheduled = true;
    // Flush on the next microtask so every card built in the same loadMods()
    // pass (a synchronous forEach) ends up in a single batch instead of one
    // request per card.
    queueMicrotask(flushModIconQueue);
  }
}

async function flushModIconQueue() {
  const jobs = modIconQueue;
  modIconQueue = [];
  modIconFlushScheduled = false;
  if (jobs.length === 0) return;

  const now = Date.now();
  // Jobs we still need to resolve this pass, keyed by hash so multiple mod
  // cards sharing the same jar hash (e.g. duplicate installs) only need one
  // lookup. Mods without a hash (metadata read failed on the backend) can't
  // be identified this way and are simply left on the fallback glyph.
  const byHash = new Map(); // hash -> [{mod, iconEl}, ...]
  for (const job of jobs) {
    const hash = job.mod && job.mod.sha1;
    if (!hash) {
      applyFallbackIcon(job.iconEl);
      continue;
    }
    const cached = modIconCache[hash];
    if (cached && typeof cached === 'object') {
      if (cached.url) {
        applyModIcon(job.iconEl, cached.url);
        continue;
      }
      if (cached.ts && (now - cached.ts) < MOD_ICON_MISS_TTL_MS) {
        applyFallbackIcon(job.iconEl);
        continue;
      }
      // Stale miss — worth a fresh retry instead of trusting it forever.
    }
    if (!byHash.has(hash)) byHash.set(hash, []);
    byHash.get(hash).push(job);
  }

  const hashesToLookup = Array.from(byHash.keys());
  if (hashesToLookup.length === 0) return;

  // Step 1: identify each jar hash on Modrinth -> project ID.
  const hashToProjectId = new Map();
  try {
    for (const chunk of chunkArray(hashesToLookup, MOD_HASH_BATCH_SIZE)) {
      const result = await api.identifyModsByHash(chunk);
      for (const hash of chunk) {
        const entry = result && result[hash];
        if (entry && entry.project_id) hashToProjectId.set(hash, entry.project_id);
      }
    }
  } catch (e) {
    // Whole batch failed (network/rate-limit) — leave everything on the
    // fallback glyph this pass; the next auto-refresh will retry since
    // nothing gets cached as a miss here.
    hashesToLookup.forEach(hash => byHash.get(hash).forEach(job => applyFallbackIcon(job.iconEl)));
    return;
  }

  // Any hash Modrinth didn't recognize at all is a genuine miss — cache it
  // (with a TTL) so we don't keep re-querying for a jar that just isn't on
  // Modrinth.
  for (const hash of hashesToLookup) {
    if (!hashToProjectId.has(hash)) {
      modIconCache[hash] = { url: null, ts: now };
      byHash.get(hash).forEach(job => applyFallbackIcon(job.iconEl));
    }
  }

  // Step 2: batch-fetch icon URLs for every distinct project ID we don't
  // already have cached, then apply to every mod that resolved to it.
  const distinctProjectIds = Array.from(new Set(hashToProjectId.values()));
  const uncachedProjectIds = distinctProjectIds.filter(id => !(id in projectIconCache));
  if (uncachedProjectIds.length > 0) {
    try {
      for (const chunk of chunkArray(uncachedProjectIds, MOD_HASH_BATCH_SIZE)) {
        const projects = await api.discoverGetProjectsBatch(chunk);
        (projects || []).forEach(p => { projectIconCache[p.id] = p.icon_url || null; });
        // Any requested ID absent from the response genuinely has no project
        // data back (deleted/private project) — cache as no-icon too so it
        // isn't refetched every pass.
        chunk.forEach(id => { if (!(id in projectIconCache)) projectIconCache[id] = null; });
      }
      saveProjectIconCache();
    } catch (e) {
      // Leave uncached IDs alone; jobs for them fall through to the fallback
      // glyph below and will retry on a later pass.
    }
  }

  for (const [hash, projectId] of hashToProjectId.entries()) {
    const iconUrl = projectIconCache[projectId] || null;
    modIconCache[hash] = { url: iconUrl, ts: now };
    byHash.get(hash).forEach(job => {
      if (iconUrl) applyModIcon(job.iconEl, iconUrl);
      else applyFallbackIcon(job.iconEl);
    });
  }
  saveModIconCache();
}

function applyFallbackIcon(iconEl) {
  if (!iconEl || !iconEl.isConnected) return;
  iconEl.classList.remove('loading');
  iconEl.innerHTML = ICON_UNKNOWN_SVG;
  iconEl.classList.add('icon-fallback');
}

let modVirtualObserver = null;
let modVirtualObserverRoot = null;

function getModVirtualObserver() {
  // Use the actual scroll container (overflow-y: auto) as the root so that
  // cards scrolled off-screen correctly fire as non-intersecting.
  // tab-mods has overflow:hidden so it does NOT scroll — using it as the
  // root means every card in the DOM is always "visible" to the observer
  // and icons would never lazy-load correctly.
  const root = document.querySelector('.mods-scroll-container') || document.getElementById('tab-mods');
  if (!modVirtualObserver || modVirtualObserverRoot !== root) {
    // Disconnect previous observer (root changed or first creation)
    if (modVirtualObserver) modVirtualObserver.disconnect();
    modVirtualObserverRoot = root;
    modVirtualObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const card = entry.target;
        if (entry.isIntersecting) {
          if (!card._isRendered) {
            renderModCardContent(card);
          }
        } else {
          if (card._isRendered) {
            unloadModCardContent(card);
          }
        }
      });
    }, {
      root: root || null,
      rootMargin: '180px 0px',
      threshold: 0,
    });
  }
  return modVirtualObserver;
}

function projectTypeForContentType(type) {
  return type === 'shaderpack' ? 'shader' : type === 'resourcepack' ? 'resourcepack' : 'mod';
}

function contentKindLabel(type) {
  if (type === 'shaderpack') return 'shader pack';
  if (type === 'resourcepack') return 'resource pack';
  if (type === 'world') return 'world';
  if (type === 'server') return 'server';
  return 'mod';
}

function renderModCardContent(card) {
  const mod = card._mod;
  const directory = card._directory;
  const type = card._type || 'mod';
  const preservedIconHtml = card._preservedIconHtml;
  if (!mod || card._isRendered) return;
  card._isRendered = true;
  card.classList.remove('is-unloaded');
  // Play the fade-in animation only on the very first render of this card —
  // not when the virtual scroll re-renders it after scrolling back to it.
  if (!card._hasEverRendered) {
    card._hasEverRendered = true;
    const idx = typeof card._staggerIndex === 'number' ? card._staggerIndex : 0;
    const delayMs = Math.min(idx * 28, 220);
    card.style.setProperty('--card-stagger-delay', `${delayMs}ms`);
    card.classList.add('card-appear');
    card.addEventListener('animationend', () => {
      card.classList.remove('card-appear');
      card.style.removeProperty('--card-stagger-delay');
    }, { once: true });
  }

  const isModpackMod = !!mod._isModpackMod;
  const modpackBadge = isModpackMod ? '<span class="modpack-subpanel-badge" style="font-size:9px; padding:1px 6px; margin-left:4px;">Modpack Built-in</span>' : '';
  const updateBtnHtml = isModpackMod ? '' : `<button class="btn-update-mod" data-path="${discoverEscape(mod.path)}" title="Update to latest version" type="button">${DOWNLOAD_ICON_SVG}</button>`;

  const badges = (mod.loader || '').split(',').map(l => l.trim()).filter(Boolean).map(l => `<span class="loader-badge ${l.toLowerCase()}">${l}</span>`).join(' ');
  card.innerHTML = `
    <div class="mod-info">
      <div class="mod-icon loading">${ICON_UNKNOWN_SVG}</div>
      <div class="mod-meta">
        <div class="mod-name">${renderMinecraftFormattedText(mod.name || '')}${modpackBadge}</div>
        <div class="mod-desc">${mod.description ? renderMinecraftFormattedText(mod.description.length > 140 ? mod.description.slice(0,137) + '…' : mod.description) : ''}</div>
        <div class="mod-version">${discoverEscape(mod.version || '')}${badges ? ' ' + badges : ''}</div>
      </div>
    </div>
    <div class="mod-actions">
      <label class="mod-toggle-wrap">
        <input type="checkbox" ${mod.enabled ? 'checked' : ''} data-path="${discoverEscape(mod.path)}" class="mod-toggle-input">
        <span class="mod-toggle-slider"></span>
      </label>
      ${updateBtnHtml}
      <button class="btn-danger-pill btn-sm btn-delete-mod" data-path="${discoverEscape(mod.path)}" title="Delete ${contentKindLabel(type)}">🗑</button>
    </div>
  `;

  const iconEl = card.querySelector('.mod-icon');
  // Only reuse a preserved icon if it's an actual successfully-loaded <img>.
  // If the preserved HTML is a fallback SVG (no <img> tag — meaning the
  // previous Modrinth lookup failed), discard it and retry the API call so
  // the icon gets another chance on every render pass instead of being
  // permanently stuck as a "?" glyph.
  if (preservedIconHtml && preservedIconHtml.includes('<img')) {
    iconEl.classList.remove('loading');
    iconEl.innerHTML = preservedIconHtml;
  } else {
    scheduleIconResolve(mod, iconEl);
  }

  const updateBtn = card.querySelector('.btn-update-mod');
  if (updateBtn && modUpdateInfo.has(mod.path)) {
    updateBtn.classList.add('has-update');
    card.classList.add('mod-update-glow');
  }
  if (updateBtn) {
    updateBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const info = modUpdateInfo.get(card.dataset.path);
    if (!info) return;
    const oldPath = card.dataset.path;
    const modLabel = mod.name || mod.file_name;
    const originalIcon = updateBtn.innerHTML;
    updateBtn.disabled = true;
    updateBtn.classList.add('is-downloading');
    updateBtn.innerHTML = '<span class="mini-spinner"></span>';
    const dlId = genDlId('mod-update');
    if (dlWidgetGeneric) dlWidgetGeneric.begin(dlId, 'Downloading…', `Updating ${modLabel}…`, { icon: 'update' });
    showToast(`Updating ${modLabel}…`, 'info');
    let ok = false;
    try {
      await trackedDiscoverDownload(directory, projectTypeForContentType(type), info.file.url, info.file.filename, dlId);
      await deleteOldModFileIfReplaced(directory, oldPath, info.file.filename);
      modUpdateInfo.delete(oldPath);
      card.classList.remove('mod-update-glow');
      showToast(`Updated ${modLabel}`, 'success');
      ok = true;
      await loadMods({ keepCards: true });
    } catch (e) {
      const cancelled = dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId);
      if (!cancelled) showToast('Update failed: ' + e, 'error');
      updateBtn.disabled = false;
      updateBtn.classList.remove('is-downloading');
      updateBtn.innerHTML = originalIcon;
    } finally {
      if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, ok, ok ? `Updated ${modLabel}` : undefined);
    }
    });
  }

  const toggleInput = card.querySelector('.mod-toggle-input');
  toggleInput.addEventListener('change', async () => {
    const wantEnabled = toggleInput.checked;
    toggleInput.disabled = true;
    try {
      const updated = await api.toggleMod(directory, mod.path, wantEnabled);
      mod.enabled = updated && typeof updated.enabled === 'boolean' ? updated.enabled : wantEnabled;
      if (updated && updated.path) {
        mod.path = updated.path;
        card.dataset.path = updated.path;
        toggleInput.dataset.path = updated.path;
        card.querySelector('.btn-delete-mod').dataset.path = updated.path;
      }
      card.classList.toggle('disabled', !mod.enabled);
    } catch (e) {
      showToast(String(e), 'error');
      toggleInput.checked = !wantEnabled;
    } finally {
      toggleInput.disabled = false;
    }
  });

  card.querySelector('.btn-delete-mod').addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const modLabel = mod.name || mod.file_name || `this ${contentKindLabel(type)}`;
    const proceed = await showConfirmDialog({
      type: 'delete',
      title: `Delete ${contentKindLabel(type).replace(/\b\w/g, c => c.toUpperCase())}`,
      message: `Are you sure you want to delete "${modLabel}"?`,
      confirmText: 'Delete',
      isDanger: true,
    });
    if (!proceed) return;
    try {
      await api.deleteMod(directory, card.dataset.path);
      card.remove();
      updateModsCount();
      updateDeleteSelectedState();
      showToast(`${contentKindLabel(type).replace(/\b\w/g, c => c.toUpperCase())} deleted`, 'success');
    } catch (e) { showToast(String(e), 'error'); }
  });
}

function unloadModCardContent(card) {
  if (!card._isRendered) return;
  const iconEl = card.querySelector('.mod-icon');
  if (iconEl && !iconEl.classList.contains('loading')) {
    card._preservedIconHtml = iconEl.innerHTML;
  }
  card._isRendered = false;
  card.classList.add('is-unloaded');
  card.innerHTML = '';
}

function createVirtualModCard(mod, directory, preservedIconHtml, type, index = 0) {
  const card = document.createElement('div');
  card.className = 'glass-card mod-card is-unloaded' + (!mod.enabled ? ' disabled' : '');
  card.dataset.path = mod.path || '';
  card.dataset.name = (mod.name || mod.file_name || '').toLowerCase();
  card._mod = mod;
  card._directory = directory;
  card._type = type || 'mod';
  card._preservedIconHtml = preservedIconHtml;
  card._isRendered = false;
  card._staggerIndex = index;
  card._reconSig = `${mod.enabled ? 1 : 0}|${mod.version || ''}`;

  card.addEventListener('click', (e) => {
    if (e.target.closest('.mod-actions')) return;
    card.classList.toggle('selected');
    updateDeleteSelectedState();
  });

  getModVirtualObserver().observe(card);
  return card;
}

function refreshModsVirtualCards() {
  const grid = document.getElementById('mods-grid');
  if (grid && modVirtualObserver) {
    grid.querySelectorAll('.mod-card').forEach(card => {
      modVirtualObserver.unobserve(card);
      modVirtualObserver.observe(card);
    });
  }
}

function unloadAllModsVirtualCards() {
  const grid = document.getElementById('mods-grid');
  if (grid) {
    grid.querySelectorAll('.mod-card').forEach(card => {
      unloadModCardContent(card);
    });
  }
}

function buildModCard(mod, directory, preservedIconHtml) {
  return createVirtualModCard(mod, directory, preservedIconHtml);
}

function updateDeleteSelectedState() {
  const grid = document.getElementById('mods-grid');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  if (!grid || !deleteSelectedBtn) return;
  const selected = grid.querySelectorAll('.mod-card.selected, .screenshot-card.selected').length;
  deleteSelectedBtn.classList.toggle('hidden', selected === 0);
  // Leave the dock's contents as they are while it animates out.
  if (selected === 0) return;
  deleteSelectedBtn.textContent = 'Delete';
  const countLabel = document.getElementById('mods-selection-count');
  if (countLabel) countLabel.textContent = `${selected} selected`;

  const checkBtn = document.getElementById('btn-check-selected-mods');
  const updateBtn = document.getElementById('btn-update-selected-mods');
  if (!checkBtn || !updateBtn) return;
  const paths = getSelectedUpdatablePaths();
  const pending = paths.filter(p => modUpdateInfo.has(p)).length;
  checkBtn.classList.toggle('hidden', paths.length === 0);
  checkBtn.disabled = modsUpdateCheckBusy;
  checkBtn.textContent = '⟳ Check updates';
  updateBtn.classList.toggle('hidden', pending === 0);
  updateBtn.disabled = modsUpdateCheckBusy;
  updateBtn.textContent = `⬆ Update (${pending})`;
}

// Selected mod/pack cards that may be checked or updated (modpack-managed
// files are left alone, same as Update All).
function getSelectedUpdatablePaths() {
  return Array.from(document.querySelectorAll('#mods-grid .mod-card.selected'))
    .map(card => card.dataset.path)
    .filter(p => p && !isModpackManagedPath(p));
}

// Checks only the given files and merges the result into what's already
// known, so other cards keep their pending updates.
async function checkUpdatesForPaths(paths) {
  if (!paths.length) return;
  if (modsUpdateCheckBusy) { showToast('An update check or download is already running', 'info'); return; }
  const type = activeContentType;
  const instance = getModsTargetInstance();
  const directory = getModsTargetDirectory();
  const key = modsCacheKey(instance, directory, type);
  setUpdateButtonsBusy(true);
  showToast('Checking for updates…', 'info');
  try {
    const up = await checkUpdatesForContent(directory, instance, type, new Set(paths));
    const map = new Map(modUpdateInfoByDir.get(key) || []);
    paths.forEach(p => map.delete(p));
    up.forEach(u => { if (u.mod && u.mod.path) map.set(u.mod.path, u); });
    modUpdateInfoByDir.set(key, map);
    if (modsCacheKey(getModsTargetInstance(), getModsTargetDirectory(), activeContentType) === key) {
      modUpdateInfo = map;
      refreshUpdateButtonsOnVisibleCards();
    }
    showToast(up.length === 0 ? 'No updates found' : `${up.length} update(s) available`, up.length === 0 ? 'success' : 'info');
  } catch (e) {
    showToast('Update check failed: ' + e, 'error');
  } finally {
    setUpdateButtonsBusy(false);
  }
}

async function updateSelectedContent() {
  if (modsUpdateCheckBusy) return;
  const ups = getSelectedUpdatablePaths().map(p => modUpdateInfo.get(p)).filter(u => u && u.file);
  if (!ups.length) return;
  setUpdateButtonsBusy(true);
  const dlId = genDlId('mods-update-selected');
  if (dlWidgetGeneric) dlWidgetGeneric.begin(dlId, 'Downloading…', `Updating ${ups.length} item${ups.length === 1 ? '' : 's'}…`, { icon: 'update' });
  let updated = 0;
  try {
    updated = await runUpdateAll(ups, dlId);
    const failed = ups.length - updated;
    if (updated > 0) showToast(`Updated ${updated} item${updated === 1 ? '' : 's'}` + (failed > 0 ? `, ${failed} failed` : ''), failed > 0 ? 'warning' : 'success');
    else if (!(dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId))) showToast('Update failed', 'error');
    await loadMods({ keepCards: true });
  } catch (e) {
    showToast('Update failed: ' + e, 'error');
  } finally {
    if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, updated > 0, updated > 0 ? `Updated ${updated}` : undefined);
    setUpdateButtonsBusy(false);
  }
}

function updateModsCount() {
  const grid = document.getElementById('mods-grid');
  const countEl = document.getElementById('mods-count');
  if (!grid || !countEl) return;
  const cardSelector = activeContentType === 'world' ? '.world-card' : activeContentType === 'server' ? '.server-card' : '.mod-card';
  const hiddenSelector = activeContentType === 'world' ? '.world-card:not(.search-hidden)' : activeContentType === 'server' ? '.server-card:not(.search-hidden)' : '.mod-card:not(.search-hidden)';
  const total = grid.querySelectorAll(cardSelector).length;
  const visible = grid.querySelectorAll(hiddenSelector).length;
  const targetInstance = getModsTargetInstance();
  const label = targetInstance ? ` for ${targetInstance.name || targetInstance.version_id}` : '';
  const unit = contentKindLabel(activeContentType);
  const countText = total === 0
    ? `0 ${unit}s` + label
    : `${visible === total ? total : visible + ' / ' + total} ${unit}${total !== 1 ? 's' : ''}${label}`;
  countEl.textContent = countText;
}

function filterMods() {
  const grid = document.getElementById('mods-grid');
  const searchInput = document.getElementById('mods-search');
  if (!grid || !searchInput) return;
  const query = searchInput.value.trim().toLowerCase();
  const cards = grid.querySelectorAll('.mod-card, .screenshot-card, .world-card, .server-card');
  cards.forEach(card => {
    const matches = !query || (card.dataset.name || '').includes(query) || (card.dataset.ip || '').includes(query);
    card.classList.toggle('search-hidden', !matches);
    card.style.display = matches ? '' : 'none';
  });

  let noResultsEl = grid.querySelector('.mods-no-results');
  const visibleCount = grid.querySelectorAll('.mod-card:not(.search-hidden), .screenshot-card:not(.search-hidden), .world-card:not(.search-hidden), .server-card:not(.search-hidden)').length;
  const showNoResults = !!query && cards.length > 0 && visibleCount === 0;
  if (showNoResults) {
    if (!noResultsEl) {
      noResultsEl = document.createElement('div');
      noResultsEl.className = 'empty-state mods-no-results';
      noResultsEl.innerHTML = `<span class="empty-icon">${ICON_SEARCH_EMPTY_SVG}</span><span>No results found</span>`;
      grid.appendChild(noResultsEl);
    }
  } else if (noResultsEl) {
    noResultsEl.remove();
  }

  if (activeContentType === 'screenshot') {
    updateScreenshotsCountFromGrid();
  } else {
    updateModsCount();
  }
}

let modsTabLoadingHideTimer = null;
let modsTabLoadingShowTimer = null;
// The overlay only appears if a load is actually slow (> ~220ms). Fast loads
// never show it at all, which removes the "whole panel blinks away and comes
// back" flash. Once shown it stays up for a minimum time so it can't strobe.
const MODS_LOADING_SHOW_DELAY_MS = 220;
const MODS_LOADING_MIN_VISIBLE_MS = 240;
let modsTabLoadingShownAt = 0;
function showModsTabLoading() {
  const overlay = document.getElementById('mods-tab-loading');
  if (!overlay) return;
  if (modsTabLoadingHideTimer) { clearTimeout(modsTabLoadingHideTimer); modsTabLoadingHideTimer = null; }
  if (overlay.classList.contains('visible') || modsTabLoadingShowTimer) return;
  modsTabLoadingShowTimer = setTimeout(() => {
    modsTabLoadingShowTimer = null;
    modsTabLoadingShownAt = performance.now();
    overlay.setAttribute('aria-hidden', 'false');
    overlay.classList.add('visible');
  }, MODS_LOADING_SHOW_DELAY_MS);
}
function hideModsTabLoading() {
  const overlay = document.getElementById('mods-tab-loading');
  if (!overlay) return;
  if (modsTabLoadingShowTimer) { clearTimeout(modsTabLoadingShowTimer); modsTabLoadingShowTimer = null; }
  if (!overlay.classList.contains('visible')) return;
  if (modsTabLoadingHideTimer) clearTimeout(modsTabLoadingHideTimer);
  const remaining = Math.max(120, MODS_LOADING_MIN_VISIBLE_MS - (performance.now() - modsTabLoadingShownAt));
  modsTabLoadingHideTimer = setTimeout(() => {
    modsTabLoadingHideTimer = null;
    overlay.classList.remove('visible');
    overlay.setAttribute('aria-hidden', 'true');
  }, remaining);
}

// ── Content type switcher (Resource Packs / Mods / Worlds) ──
// Only 'mod' is fully wired up to the backend today; the other two show a
// placeholder so the toggle is honest about what it currently does.
let activeContentType = 'mod';
// Bumped every time the content type switches so an in-flight load from a
// previous type (mods/resourcepacks/shaderpacks/screenshots) can tell it's
// stale once its await resolves and bail out instead of overwriting the
// grid with content nobody asked for anymore (was the "switch tabs fast
// and the old list is still there" bug).
let modsLoadGeneration = 0;
// Fingerprint of what the mods/packs grid is currently showing. The background
// refresh compares against it and skips the rebuild when nothing changed, so
// the cards don't blink every refresh tick.
let modsGridSignature = '';
function modsListSignature(kind, directory, items) {
  return kind + '|' + directory + '|' + items.map(m => `${m.path}|${m.enabled ? 1 : 0}|${m.version || ''}`).join('\n');
}
const CONTENT_TYPE_LABELS = {
  mod: 'Mods',
  resourcepack: 'Resource Packs',
  shaderpack: 'Shader Packs',
  world: 'Worlds',
  server: 'Servers',
  screenshot: 'Screenshots',
};

function setContentType(type) {
  activeContentType = type;
  modsLoadGeneration++;
  const label = CONTENT_TYPE_LABELS[type] || 'Content';
  const searchInput = document.getElementById('mods-search');
  const grid = document.getElementById('mods-grid');
  const countEl = document.getElementById('mods-count');
  const rightPanel = document.querySelector('.mods-top-panel-right');
  const subpanel = document.getElementById('modpack-mods-subpanel');
  const checkUpdatesBtn = document.getElementById('btn-check-updates');
  const fixModsRunBtn = document.getElementById('btn-fix-mods-run');
  const fixModsWrapper = document.querySelector('.fix-mods-wrapper');
  const exportBtn = document.getElementById('btn-export-mods');
  const importBtn = document.getElementById('btn-import-mods');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  const openBtn = document.getElementById('btn-open-mods');

  // The panel title stays a static "Manage" — the segmented toggle above it
  // already shows which content type is selected, so echoing it here too
  // would just be redundant.
  if (searchInput) searchInput.placeholder = `⌕ Search ${label.toLowerCase()}…`;

  // Mods, Resource Packs, Shader Packs, Screenshots, Worlds, and Servers all share
  // the toolbar (with content-appropriate buttons shown/hidden).
  const isManageable = type === 'mod' || type === 'resourcepack' || type === 'shaderpack' || type === 'screenshot' || type === 'world' || type === 'server';
  const modOnlyDisplay = type === 'mod' ? '' : 'none';

  const addServerBtn = document.getElementById('btn-add-server');
  const addContentBtn = document.getElementById('btn-add-content');
  const canDiscoverAdd = type === 'mod' || type === 'resourcepack' || type === 'shaderpack';
  if (addContentBtn) {
    addContentBtn.style.display = canDiscoverAdd ? '' : 'none';
    addContentBtn.title = `Discover and add ${label.toLowerCase()} to this instance`;
  }

  if (rightPanel) rightPanel.style.display = isManageable ? '' : 'none';
  if (countEl) countEl.style.display = isManageable ? '' : 'none';
  if (fixModsRunBtn) fixModsRunBtn.style.display = modOnlyDisplay;
  if (fixModsWrapper) fixModsWrapper.style.display = modOnlyDisplay;
  if (exportBtn) exportBtn.style.display = modOnlyDisplay;
  if (importBtn) importBtn.style.display = modOnlyDisplay;
  if (addServerBtn) addServerBtn.style.display = type === 'server' ? '' : 'none';
  // Check Updates doesn't apply to screenshots, worlds, or servers
  const canUpdate = type === 'mod' || type === 'resourcepack' || type === 'shaderpack';
  if (checkUpdatesBtn) checkUpdatesBtn.style.display = canUpdate ? '' : 'none';
  const updateAllBtnEl = document.getElementById('btn-update-all');
  if (updateAllBtnEl) updateAllBtnEl.style.display = canUpdate ? '' : 'none';
  if (openBtn) openBtn.title = `Open this instance's ${label.toLowerCase()} folder`;
  // The screenshots, worlds, and servers grids use their own CSS layout classes
  if (grid) {
    grid.classList.toggle('screenshots-mode', type === 'screenshot');
    grid.classList.toggle('worlds-mode', type === 'world');
    grid.classList.toggle('servers-mode', type === 'server');
  }

  if (type !== 'mod' && subpanel) subpanel.classList.add('hidden');

  if (isManageable) {
    showModsTabLoading();
    Promise.resolve(loadMods()).catch(() => {}).finally(() => hideModsTabLoading());
  } else {
    hideModsTabLoading();
    if (subpanel) subpanel.classList.add('hidden');
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
    if (grid) {
      grid.innerHTML = `<div class="empty-state"><span>${label} management is coming soon</span></div>`;
    }
  }
}

// ── Sliding indicator for the Content Type panel ──────────────────────────
(function initContentTypeIndicator() {
  const body = document.querySelector('.mods-type-body');
  if (!body) return;

  const indicator = document.createElement('div');
  indicator.className = 'content-type-indicator';
  body.prepend(indicator);

  function updateContentTypeIndicator(btn, immediate = false) {
    if (!btn || !body) return;
    const bodyRect = body.getBoundingClientRect();
    const btnRect  = btn.getBoundingClientRect();
    if (btnRect.width === 0 || btnRect.height === 0) return;

    const x = btnRect.left - bodyRect.left;
    const y = btnRect.top - bodyRect.top + body.scrollTop;

    if (immediate) {
      indicator.style.transition = 'none';
    }
    indicator.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    indicator.style.width     = `${Math.round(btnRect.width)}px`;
    indicator.style.height    = `${Math.round(btnRect.height)}px`;

    if (!indicator.classList.contains('ready')) {
      indicator.classList.add('ready');
    }

    if (immediate) {
      indicator.offsetHeight; // force reflow
      indicator.style.transition = '';
    }
  }

  // Export so tab switches or resizes can refresh indicator alignment
  window.refreshContentTypeIndicator = function(immediate = false) {
    const active = body.querySelector('.content-type-segment.active');
    if (active) updateContentTypeIndicator(active, immediate);
  };

  // Updates availability of content types based on whether instance is vanilla or null
  window.updateContentTypeAvailability = function() {
    const inst = getModsTargetInstance();
    const isVanilla = !inst || !inst.loader || inst.loader.toLowerCase() === 'vanilla';
    const noInstance = !inst;

    // Manage tab overlay when no instance is selected
    const noInstOverlay = document.getElementById('mods-no-instance-overlay');
    if (noInstOverlay) {
      noInstOverlay.classList.toggle('hidden', !noInstance);
    }
    const topPanel = document.querySelector('.mods-top-panel');
    if (topPanel) {
      topPanel.style.pointerEvents = noInstance ? 'none' : '';
      topPanel.style.opacity = noInstance ? '0.45' : '';
    }

    const modBtn = document.getElementById('content-type-mod');
    const shaderBtn = document.getElementById('content-type-shaderpack');

    if (modBtn) {
      modBtn.classList.toggle('is-disabled', isVanilla);
      modBtn.classList.toggle('at-bottom', isVanilla);
      modBtn.title = isVanilla ? 'Mods require a mod loader (Fabric, Forge, NeoForge, or Quilt)' : '';
    }
    if (shaderBtn) {
      shaderBtn.classList.toggle('is-disabled', isVanilla);
      shaderBtn.classList.toggle('at-bottom', isVanilla);
      shaderBtn.title = isVanilla ? 'Shader packs require a modded instance (OptiFine or Iris)' : '';
    }

    // If currently on an unavailable tab while vanilla, automatically switch to Resource Packs
    if (isVanilla && (activeContentType === 'mod' || activeContentType === 'shaderpack')) {
      const rpBtn = document.getElementById('content-type-resourcepack');
      if (rpBtn) {
        document.querySelectorAll('.content-type-segment').forEach(b => b.classList.remove('active'));
        rpBtn.classList.add('active');
        setContentType('resourcepack');
      }
    }

    window.refreshContentTypeIndicator(true);
  };

  // Check whenever visibility changes via IntersectionObserver
  const io = new IntersectionObserver((entries) => {
    if (entries.some(e => e.isIntersecting)) {
      window.refreshContentTypeIndicator(true);
    }
  }, { threshold: 0.05 });
  io.observe(body);

  window.addEventListener('resize', () => {
    window.refreshContentTypeIndicator(true);
  });

  document.querySelectorAll('.content-type-segment').forEach(btn => {
    btn.addEventListener('click', (e) => {
      if (btn.classList.contains('is-disabled')) {
        const inst = getModsTargetInstance();
        if (!inst) {
          showToast('Please select an instance first.', 'info', 'No instance');
        } else {
          showToast(`This feature is not supported on Vanilla instances. Edit instance to install a mod loader.`, 'warning', 'Vanilla Instance');
        }
        return;
      }
      if (btn.classList.contains('active') || activeContentType === btn.dataset.contentType) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      document.querySelectorAll('.content-type-segment').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      updateContentTypeIndicator(btn, false);
      setContentType(btn.dataset.contentType);
    });
  });

  // Add button in top panel to teleport to Discover tab for current active content type
  const topAddBtn = document.getElementById('btn-add-content');
  if (topAddBtn) {
    topAddBtn.addEventListener('click', () => {
      // Mapping from Manage activeContentType to Discover data-type
      let discoverType = 'mod';
      if (activeContentType === 'resourcepack') discoverType = 'resourcepack';
      else if (activeContentType === 'shaderpack') discoverType = 'shader';
      else if (activeContentType === 'mod') discoverType = 'mod';

      // 1. Switch to Discover tab
      const discoverTabBtn = document.querySelector('.pill-tab[data-tab="discover"]');
      if (discoverTabBtn) {
        discoverTabBtn.click();
      }

      // 2. Select corresponding type in Discover
      const discoverTypeBtn = document.querySelector(`.discover-segment[data-type="${discoverType}"]`);
      if (discoverTypeBtn) {
        setTimeout(() => {
          discoverTypeBtn.click();
        }, 50);
      }
    });
  }
})();

let currentModpackInfo = null;
let activeModsView = 'normal'; // 'normal' | 'modpack'

async function loadMods(opts) {
  const auto = !!(opts && opts.auto === true);
  if (activeContentType === 'resourcepack' || activeContentType === 'shaderpack') {
    return loadPacksGrid(activeContentType, auto, !!(opts && opts.keepCards));
  }
  if (activeContentType === 'screenshot') {
    return loadScreenshotsGrid(auto);
  }
  if (activeContentType === 'world') {
    return loadWorldsGrid(auto);
  }
  if (activeContentType === 'server') {
    return loadServersGrid();
  }
  if (!settings) return;
  // Snapshot the generation so that if the user switches content type again
  // before our awaits below resolve, we can tell our result is stale and
  // skip rendering it instead of stomping on whatever loaded after us.
  const myGeneration = modsLoadGeneration;
  const grid = document.getElementById('mods-grid');
  const countEl = document.getElementById('mods-count');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  const subpanel = document.getElementById('modpack-mods-subpanel');
  const tabMods = document.getElementById('tab-mods');

  const isFirstLoad = grid.children.length === 0;
  if (isFirstLoad) grid.innerHTML = '<div class="empty-state"><span>Loading content…</span></div>';

  const targetInstance = getModsTargetInstance();
  const directory = targetInstance ? (targetInstance.directory || settings.game_directory) : settings.game_directory;

  // Check if current instance is a modpack
  try {
    currentModpackInfo = await api.getModpackInfo(directory);
  } catch {
    currentModpackInfo = null;
  }
  // The content type (or instance) changed while we were awaiting — bail
  // out so this stale response doesn't overwrite whatever the user
  // switched to.
  if (myGeneration !== modsLoadGeneration) return;

  const isModpackInstance = !!(currentModpackInfo && currentModpackInfo.mods && currentModpackInfo.mods.length > 0);
  if (subpanel) {
    subpanel.classList.toggle('hidden', !isModpackInstance);
    if (isModpackInstance) {
      const nameEl = document.getElementById('modpack-subpanel-name');
      if (nameEl) nameEl.textContent = currentModpackInfo.pack_name || targetInstance?.name || 'Modpack';
    }
  }

  if (!isModpackInstance) {
    activeModsView = 'normal';
  }

  if (tabMods) {
    tabMods.classList.toggle('modpack-mods-active', activeModsView === 'modpack');
  }

  // Update top toolbar action buttons visibility
  const isModpackView = isModpackInstance && activeModsView === 'modpack';
  const checkUpdatesBtn = document.getElementById('btn-check-updates');
  const fixModsRunBtn = document.getElementById('btn-fix-mods-run');
  const fixModsWrapper = document.querySelector('.fix-mods-wrapper');
  if (checkUpdatesBtn) checkUpdatesBtn.style.display = isModpackView ? 'none' : '';
  const updateAllBtnEl2 = document.getElementById('btn-update-all');
  if (updateAllBtnEl2) updateAllBtnEl2.style.display = isModpackView ? 'none' : '';
  if (fixModsRunBtn) fixModsRunBtn.style.display = isModpackView ? 'none' : '';
  if (fixModsWrapper) fixModsWrapper.style.display = isModpackView ? 'none' : '';

  const hintEl = document.getElementById('modpack-subpanel-hint');
  if (hintEl) {
    hintEl.innerHTML = isModpackView
      ? `<span class="hint-icon" aria-hidden="true">${ICON_LOCK_SVG}</span>Modpack Managed (Read-only for Updates)`
      : 'Showing user installed mods';
  }

  const normalTabBtn = document.getElementById('btn-mods-view-normal');
  const modpackTabBtn = document.getElementById('btn-mods-view-modpack');
  if (normalTabBtn) normalTabBtn.classList.toggle('active', activeModsView === 'normal');
  if (modpackTabBtn) modpackTabBtn.classList.toggle('active', activeModsView === 'modpack');

  modUpdateInfo = modUpdateInfoByDir.get(modsCacheKey(targetInstance, directory)) || new Map();
  refreshUpdateAllButton();

  const preservedIcons = new Map();
  grid.querySelectorAll('.mod-card').forEach(card => {
    const path = card.dataset.path;
    const iconEl = card.querySelector('.mod-icon');
    if (path && iconEl && !iconEl.classList.contains('loading')) {
      preservedIcons.set(path, iconEl.innerHTML);
    } else if (path && card._preservedIconHtml) {
      preservedIcons.set(path, card._preservedIconHtml);
    }
  });

  try {
    const allMods = await api.listMods(directory);
    if (myGeneration !== modsLoadGeneration) return;

    // Separate mods into normal and modpack
    const packModSet = new Set(
      (currentModpackInfo && currentModpackInfo.mods ? currentModpackInfo.mods : []).map(m => {
        const base = m.split(/[/\\]/).pop().toLowerCase();
        return base.endsWith('.disabled') ? base.slice(0, -9) : base;
      })
    );

    const normalMods = [];
    const modpackMods = [];

    allMods.forEach(mod => {
      const fileName = (mod.path || '').split(/[/\\]/).pop().toLowerCase();
      const cleanFileName = fileName.endsWith('.disabled') ? fileName.slice(0, -9) : fileName;
      if (packModSet.has(cleanFileName) || packModSet.has(fileName)) {
        mod._isModpackMod = true;
        modpackMods.push(mod);
      } else {
        mod._isModpackMod = false;
        normalMods.push(mod);
      }
    });

    const normalCountEl = document.getElementById('badge-normal-mods-count');
    const modpackCountEl = document.getElementById('badge-modpack-mods-count');
    if (normalCountEl) normalCountEl.textContent = normalMods.length;
    if (modpackCountEl) modpackCountEl.textContent = modpackMods.length;

    const displayedMods = isModpackView ? modpackMods : (isModpackInstance ? normalMods : allMods);

    const sig = modsListSignature(`mod:${activeModsView}:${isModpackInstance ? 1 : 0}`, directory, displayedMods);
    if (auto && sig === modsGridSignature && grid.querySelector('.mod-card')) return;
    modsGridSignature = sig;

    if (opts && opts.keepCards && displayedMods.length > 0 && grid.querySelector('.mod-card')) {
      reconcileModCards(grid, displayedMods, directory, 'mod', preservedIcons);
      updateModsCount();
      updateDeleteSelectedState();
      filterMods();
      refreshUpdateButtonsOnVisibleCards();
      return;
    }

    const frag = document.createDocumentFragment();
    if (displayedMods.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `<span class="empty-icon">${ICON_EMPTY_BOX_SVG}</span><span>${isModpackView ? 'No modpack mods found' : 'No user mods added'}</span>`;
      frag.appendChild(empty);
    } else {
      displayedMods.forEach((mod, index) => frag.appendChild(createVirtualModCard(mod, directory, preservedIcons.get(mod.path), 'mod', index)));
    }
    grid.innerHTML = '';
    grid.appendChild(frag);

    // Newly rendered cards start unselected, so Delete Selected has
    // nothing to act on yet — it reappears once something is selected.
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
    updateModsCount();
    filterMods();
  } catch (e) {
    grid.innerHTML = `<div class="empty-state"><span style="color:var(--danger)">${e}</span></div>`;
    if (countEl) countEl.textContent = '';
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
  }
}

// Resource Packs / Shader Packs share the mods grid, card layout, icon
// cache, and update machinery — this is their equivalent of the 'mod'
// branch above, just against `list_packs`/the resourcepacks|shaderpacks
// folder instead of `list_mods`/mods, and with no modpack-mods subpanel
// (packs aren't split into "user" vs "modpack-managed").
async function loadPacksGrid(type, auto, keepCards) {
  if (!settings) return;
  const myGeneration = modsLoadGeneration;
  const grid = document.getElementById('mods-grid');
  const countEl = document.getElementById('mods-count');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  const subpanel = document.getElementById('modpack-mods-subpanel');
  if (!grid) return;
  if (subpanel) subpanel.classList.add('hidden');

  const isFirstLoad = grid.children.length === 0;
  if (isFirstLoad) grid.innerHTML = '<div class="empty-state"><span>Loading content…</span></div>';

  const targetInstance = getModsTargetInstance();
  const directory = targetInstance ? (targetInstance.directory || settings.game_directory) : settings.game_directory;

  modUpdateInfo = modUpdateInfoByDir.get(modsCacheKey(targetInstance, directory, type)) || new Map();
  refreshUpdateAllButton();

  const preservedIcons = new Map();
  grid.querySelectorAll('.mod-card').forEach(card => {
    const path = card.dataset.path;
    const iconEl = card.querySelector('.mod-icon');
    if (path && iconEl && !iconEl.classList.contains('loading')) {
      preservedIcons.set(path, iconEl.innerHTML);
    } else if (path && card._preservedIconHtml) {
      preservedIcons.set(path, card._preservedIconHtml);
    }
  });

  try {
    const items = await api.listPacks(directory, type);
    if (myGeneration !== modsLoadGeneration) return;
    const unit = contentKindLabel(type);
    const sig = modsListSignature(`pack:${type}`, directory, items);
    if (auto && sig === modsGridSignature && grid.querySelector('.mod-card')) return;
    modsGridSignature = sig;
    if (keepCards && items.length > 0 && grid.querySelector('.mod-card')) {
      reconcileModCards(grid, items, directory, type, preservedIcons);
      updateModsCount();
      updateDeleteSelectedState();
      filterMods();
      refreshUpdateButtonsOnVisibleCards();
      return;
    }
    const frag = document.createDocumentFragment();
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `<span class="empty-icon">${ICON_EMPTY_BOX_SVG}</span><span>No ${unit}s added</span>`;
      frag.appendChild(empty);
    } else {
      items.forEach((item, index) => frag.appendChild(createVirtualModCard(item, directory, preservedIcons.get(item.path), type, index)));
    }
    grid.innerHTML = '';
    grid.appendChild(frag);

    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
    updateModsCount();
    filterMods();
  } catch (e) {
    grid.innerHTML = `<div class="empty-state"><span style="color:var(--danger)">${e}</span></div>`;
    if (countEl) countEl.textContent = '';
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
  }
}

// ── Worlds ────────────────────────────────────────────────────────────────
// Shows Minecraft world saves. Each card displays the world name, game mode,
// version, last-played date and size. Icons are loaded asynchronously.
async function loadWorldsGrid(auto) {
  if (!settings) return;
  const myGeneration = modsLoadGeneration;
  const grid = document.getElementById('mods-grid');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  const subpanel = document.getElementById('modpack-mods-subpanel');
  const countEl = document.getElementById('mods-count');
  if (!grid) return;
  if (subpanel) subpanel.classList.add('hidden');

  if (!settings) {
    grid.innerHTML = '<div class="empty-state"><span>Settings not loaded yet — try again in a moment.</span></div>';
    return;
  }

  const targetInstance = getModsTargetInstance();
  const directory = targetInstance
    ? (targetInstance.directory || settings.game_directory)
    : settings.game_directory;

  // Only blank the grid for a real (re)load. A quiet refresh keeps the
  // current cards on screen until we know something actually changed.
  const hasWorldCards = !!grid.querySelector('.world-card');
  if (!(auto && hasWorldCards)) {
    grid.innerHTML = '<div class="empty-state"><span>Loading worlds…</span></div>';
  }

  try {
    const worlds = await api.listWorlds(directory);
    if (myGeneration !== modsLoadGeneration) return;

    const worldSig = 'world|' + directory + '|' + JSON.stringify(worlds);
    if (auto && hasWorldCards && worldSig === modsGridSignature) return;
    modsGridSignature = worldSig;

    grid.innerHTML = '';

    if (worlds.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `<span class="empty-icon">${ICON_EMPTY_BOX_SVG}</span><span>No worlds found</span><span style="font-size:11px;color:var(--text-muted);margin-top:4px">${escapeHtml(directory)}/saves/</span>`;
      grid.appendChild(empty);
      if (countEl) {
        const label = targetInstance ? ` for ${targetInstance.name || targetInstance.version_id}` : '';
        countEl.textContent = `0 worlds${label}`;
      }
      if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
      return;
    }

    const frag = document.createDocumentFragment();
    worlds.forEach((world, index) => frag.appendChild(createWorldCard(world, index)));
    grid.appendChild(frag);

    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
    updateModsCount();
    filterMods();

    // Load world icons asynchronously so they don't block initial render
    grid.querySelectorAll('.world-card[data-has-icon="true"]').forEach(card => {
      const imgEl = card.querySelector('.world-icon img');
      const worldPath = card.dataset.path;
      if (!imgEl || !worldPath) return;
      api.readWorldIcon(worldPath).then(dataUrl => {
        imgEl.src = dataUrl;
        imgEl.style.display = '';
        const svgEl = card.querySelector('.world-icon svg');
        if (svgEl) svgEl.style.display = 'none';
      }).catch(() => {
        // Leave the globe SVG fallback visible
      });
    });
  } catch (e) {
    grid.innerHTML = `<div class="empty-state"><span style="color:var(--danger)">Failed to load worlds: ${escapeHtml(String(e))}</span><span style="font-size:11px;color:var(--text-muted);margin-top:4px">Scanned: ${escapeHtml(directory)}/saves/</span></div>`;
    if (countEl) countEl.textContent = '';
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
  }
}

function createWorldCard(world, index = 0) {
  const card = document.createElement('div');
  card.className = 'world-card card-appear';
  const delayMs = Math.min(index * 28, 220);
  card.style.setProperty('--card-stagger-delay', `${delayMs}ms`);
  card.addEventListener('animationend', () => {
    card.classList.remove('card-appear');
    card.style.removeProperty('--card-stagger-delay');
  }, { once: true });
  card.dataset.path = world.path;
  card.dataset.name = (world.name || world.folder_name || '').toLowerCase();
  card.dataset.hasIcon = world.has_icon ? 'true' : 'false';

  const lastPlayed = world.last_played_ms > 0
    ? new Date(world.last_played_ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : 'Never';

  const size = fmtBytes(world.size_bytes);
  const badgeClass = world.hardcore ? 'hardcore' : world.game_mode === 'Creative' ? 'creative' : '';
  const displayName = world.name || world.folder_name || 'Unknown World';

  const globeSvg = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.7"/><path d="M3.5 12h17M12 3.5c2.3 2.3 3.5 5.3 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.3-3.5-8.5s1.2-6.2 3.5-8.5Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>`;
  const trashSvg = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" xmlns="http://www.w3.org/2000/svg"><path d="M4 7h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M9.5 7V5.2c0-.66.54-1.2 1.2-1.2h2.6c.66 0 1.2.54 1.2 1.2V7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.5 7 7.3 19a1.6 1.6 0 0 0 1.6 1.5h6.2a1.6 1.6 0 0 0 1.6-1.5L17.5 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const folderSvg = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" xmlns="http://www.w3.org/2000/svg"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6H10l2 2.5H18a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 18 19.5H5.5A2.5 2.5 0 0 1 3 17V8.5Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>`;
  const playSvg = `<svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13" xmlns="http://www.w3.org/2000/svg"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

  card.innerHTML = `
    <div class="world-icon">
      <img src="" alt="${escapeHtml(displayName)}" style="display:none">
      ${globeSvg}
    </div>
    <div class="world-meta" style="margin-left:12px">
      <div class="world-name" title="${escapeHtml(displayName)}">${renderMinecraftFormattedText(displayName)}</div>
      <div class="world-details-row">
        <span class="world-mode-badge ${badgeClass}">${escapeHtml(world.game_mode || 'Survival')}</span>
        ${world.version ? `<span class="world-version-tag">${escapeHtml(world.version)}</span>` : ''}
      </div>
      <div class="world-sub-row">
        <span>Last played: ${lastPlayed}</span>
        <span>${size}</span>
      </div>
    </div>
    <div class="world-actions">
      <button class="btn-play-world" title="Play this world (Quick Play)">${playSvg} Play</button>
      <button class="btn-open-world-folder" title="Open world folder">${folderSvg}</button>
      <button class="btn-delete-world" title="Delete world">${trashSvg}</button>
    </div>
  `;

  // Selection (click on card body, not buttons)
  card.addEventListener('click', e => {
    if (e.target.closest('.world-actions')) return;
    card.classList.toggle('selected');
    const anySelected = document.querySelectorAll('.world-card.selected').length > 0;
    const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
    if (deleteSelectedBtn) deleteSelectedBtn.classList.toggle('hidden', !anySelected);
  });

  // Play world button (Quick Play)
  const playBtn = card.querySelector('.btn-play-world');
  if (playBtn) {
    playBtn.addEventListener('click', async e => {
      e.stopPropagation();
      const targetInstance = getModsTargetInstance();
      if (!targetInstance) {
        showToast('Please select an instance first', 'error');
        return;
      }
      const worldFolderName = world.folder_name || world.name;
      try {
        showToast(`Launching ${targetInstance.name || targetInstance.version_id} into "${displayName}"…`, 'info');
        await api.launchGame(targetInstance.version_id, null, worldFolderName, null);
      } catch (err) {
        showToast('Launch failed: ' + err, 'error');
      }
    });
  }

  // Open world folder button
  const openBtn = card.querySelector('.btn-open-world-folder');
  if (openBtn) {
    openBtn.addEventListener('click', async e => {
      e.stopPropagation();
      // world.path = <game_dir>/saves/<world_name>
      // open_worlds_folder expects game_dir (it appends /saves/ internally)
      // So go two path segments up from world.path
      const sep = world.path.includes('\\') ? '\\' : '/';
      const parts = world.path.split(sep);
      parts.pop(); // remove world folder name
      parts.pop(); // remove 'saves'
      const gameDir = parts.join(sep);
      await api.openWorldsFolder(gameDir).catch(() => {});
    });
  }

  // Delete individual world button
  const deleteBtn = card.querySelector('.btn-delete-world');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async e => {
      e.stopPropagation();
      const confirmed = await showConfirmDialog({
        type: 'delete',
        title: 'Delete World',
        message: `Are you sure you want to permanently delete "${displayName}"? This cannot be undone.`,
        confirmText: 'Delete World',
        isDanger: true,
      });
      if (!confirmed) return;
      try {
        await api.deleteWorld(world.path);
        card.remove();
        updateModsCount();
        filterMods();
        showToast(`Deleted "${displayName}"`, 'success');
      } catch (err) {
        showToast('Failed to delete world: ' + err, 'error');
      }
    });
  }

  return card;
}

// ── Servers ───────────────────────────────────────────────────────────────
// Shows multiplayer servers from servers.dat.
// Displays server icon, name, IP, and quick copy-to-clipboard action.
async function loadServersGrid() {
  if (!settings) return;
  const myGeneration = modsLoadGeneration;
  const grid = document.getElementById('mods-grid');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  const subpanel = document.getElementById('modpack-mods-subpanel');
  const countEl = document.getElementById('mods-count');
  if (!grid) return;
  if (subpanel) subpanel.classList.add('hidden');

  const targetInstance = getModsTargetInstance();
  const directory = targetInstance
    ? (targetInstance.directory || settings.game_directory)
    : settings.game_directory;

  grid.innerHTML = '<div class="empty-state"><span>Loading servers…</span></div>';

  try {
    const servers = await api.listServers(directory);
    if (myGeneration !== modsLoadGeneration) return;

    grid.innerHTML = '';

    if (!servers || servers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `<span class="empty-icon">${ICON_EMPTY_BOX_SVG}</span><span>No servers found</span><span style="font-size:11px;color:var(--text-muted);margin-top:4px">${escapeHtml(directory)}/servers.dat</span>`;
      grid.appendChild(empty);
      if (countEl) {
        const label = targetInstance ? ` for ${targetInstance.name || targetInstance.version_id}` : '';
        countEl.textContent = `0 servers${label}`;
      }
      if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
      return;
    }

    const frag = document.createDocumentFragment();
    servers.forEach((server, index) => frag.appendChild(createServerCard(server, index)));
    grid.appendChild(frag);

    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
    updateModsCount();
    filterMods();
  } catch (e) {
    grid.innerHTML = `<div class="empty-state"><span style="color:var(--danger)">Failed to load servers: ${escapeHtml(String(e))}</span></div>`;
    if (countEl) countEl.textContent = '';
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
  }
}

function renderMinecraftFormattedText(raw) {
  if (!raw) return '';
  const s = String(raw);
  // Match both section (§) and ampersand (&) formatting codes
  // Valid codes: 0-9, a-f (colors), l, m, n, o, k (formats), r (reset)
  const re = /[§&]([0-9a-fA-Fk-oK-OrR])/g;
  if (!re.test(s)) {
    return escapeHtml(s);
  }

  let html = '';
  let currentColor = null;
  const formats = new Set();

  function openSpans() {
    let classes = [];
    if (currentColor) classes.push('mc-c-' + currentColor);
    for (const f of formats) {
      classes.push('mc-f-' + f);
    }
    if (classes.length > 0) {
      return `<span class="${classes.join(' ')}">`;
    }
    return '';
  }

  function closeSpans() {
    if (currentColor || formats.size > 0) {
      return '</span>';
    }
    return '';
  }

  let lastIndex = 0;
  re.lastIndex = 0;
  let match;

  while ((match = re.exec(s)) !== null) {
    const textChunk = s.slice(lastIndex, match.index);
    if (textChunk) {
      html += escapeHtml(textChunk);
    }

    const code = match[1].toLowerCase();
    if (code >= '0' && code <= '9' || (code >= 'a' && code <= 'f')) {
      html += closeSpans();
      currentColor = code;
      formats.clear();
      html += openSpans();
    } else if (code === 'r') {
      html += closeSpans();
      currentColor = null;
      formats.clear();
    } else {
      html += closeSpans();
      formats.add(code);
      html += openSpans();
    }

    lastIndex = re.lastIndex;
  }

  const remaining = s.slice(lastIndex);
  if (remaining) {
    html += escapeHtml(remaining);
  }
  html += closeSpans();

  return html;
}

function createServerCard(server, index = 0) {
  const card = document.createElement('div');
  card.className = 'server-card card-appear';
  const delayMs = Math.min(index * 28, 220);
  card.style.setProperty('--card-stagger-delay', `${delayMs}ms`);
  card.addEventListener('animationend', () => {
    card.classList.remove('card-appear');
    card.style.removeProperty('--card-stagger-delay');
  }, { once: true });
  card.dataset.name = (server.name || '').toLowerCase();
  card.dataset.ip = (server.ip || '').toLowerCase();

  const displayName = server.name || server.ip || 'Minecraft Server';
  const serverIp = server.ip || '';

  const serverIconSvg = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="4" width="18" height="6" rx="2" stroke="currentColor" stroke-width="1.8"/><rect x="3" y="14" width="18" height="6" rx="2" stroke="currentColor" stroke-width="1.8"/><circle cx="7" cy="7" r="1" fill="currentColor"/><circle cx="7" cy="17" r="1" fill="currentColor"/></svg>`;
  const copySvg = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" xmlns="http://www.w3.org/2000/svg"><rect x="9" y="9" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.8"/></svg>`;
  const trashSvg = `<svg viewBox="0 0 24 24" fill="none" width="14" height="14" xmlns="http://www.w3.org/2000/svg"><polyline points="3 6 5 6 21 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const playSvg = `<svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13" xmlns="http://www.w3.org/2000/svg"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

  card.innerHTML = `
    <div class="server-icon">
      ${server.icon_base64 ? `<img src="${escapeHtml(server.icon_base64)}" alt="${escapeHtml(displayName)}">` : serverIconSvg}
    </div>
    <div class="server-meta">
      <div class="server-header">
        <div class="server-name" title="${escapeHtml(displayName)}">${renderMinecraftFormattedText(displayName)}</div>
        <div class="server-badges">
          <span class="server-badge-players">Pinging…</span>
          <span class="server-badge-ping" style="display:none;"></span>
        </div>
      </div>
      <div class="server-motd motd-loading">Checking status…</div>
    </div>
    <div class="server-actions">
      <button class="btn-play-server" title="Connect to server (Quick Play)">${playSvg} Join</button>
      <button class="btn-copy-server-ip" title="Copy server address (${escapeHtml(serverIp)})">${copySvg}</button>
      <button class="btn-delete-server" title="Remove server">${trashSvg}</button>
    </div>
  `;

  // Fetch live server ping, MOTD, player counts, and icon in background
  if (serverIp) {
    api.pingServer(serverIp).then(status => {
      if (!card.isConnected) return;
      const playerBadge = card.querySelector('.server-badge-players');
      const pingBadge = card.querySelector('.server-badge-ping');
      const motdEl = card.querySelector('.server-motd');
      const iconWrap = card.querySelector('.server-icon');

      if (!status || !status.online) {
        if (playerBadge) {
          playerBadge.textContent = '🔴 Offline';
          playerBadge.classList.add('offline');
        }
        if (pingBadge) pingBadge.style.display = 'none';
        if (motdEl) {
          motdEl.textContent = "Can't connect to server";
          motdEl.classList.remove('motd-loading');
        }
        return;
      }

      // Online!
      if (playerBadge) {
        playerBadge.classList.remove('offline');
        if (status.players_online !== null && status.players_online !== undefined) {
          playerBadge.textContent = `🟢 ${status.players_online}${status.players_max ? `/${status.players_max}` : ''}`;
        } else {
          playerBadge.textContent = '🟢 Online';
        }
      }

      if (pingBadge && status.latency_ms !== null && status.latency_ms !== undefined) {
        pingBadge.textContent = `${status.latency_ms}ms`;
        pingBadge.style.display = '';
      }

      if (motdEl) {
        motdEl.classList.remove('motd-loading');
        if (status.motd) {
          motdEl.innerHTML = renderMinecraftFormattedText(status.motd);
        } else {
          motdEl.textContent = 'A Minecraft Server';
        }
      }

      // Auto-fetch icon if the server didn't already have one in servers.dat
      if (!server.icon_base64 && status.favicon && iconWrap) {
        iconWrap.innerHTML = `<img src="${escapeHtml(status.favicon)}" alt="${escapeHtml(displayName)}">`;
      }
    }).catch(() => {
      if (!card.isConnected) return;
      const playerBadge = card.querySelector('.server-badge-players');
      const motdEl = card.querySelector('.server-motd');
      if (playerBadge) {
        playerBadge.textContent = '🔴 Offline';
        playerBadge.classList.add('offline');
      }
      if (motdEl) {
        motdEl.textContent = "Can't connect to server";
        motdEl.classList.remove('motd-loading');
      }
    });
  }

  // Play server button (Quick Play)
  const playBtn = card.querySelector('.btn-play-server');
  if (playBtn) {
    playBtn.addEventListener('click', async e => {
      e.stopPropagation();
      const targetInstance = getModsTargetInstance();
      if (!targetInstance) {
        showToast('Please select an instance first', 'error');
        return;
      }
      if (!serverIp) {
        showToast('Server address is empty', 'error');
        return;
      }
      try {
        showToast(`Launching ${targetInstance.name || targetInstance.version_id} and joining ${serverIp}…`, 'info');
        await api.launchGame(targetInstance.version_id, null, null, serverIp);
      } catch (err) {
        showToast('Launch failed: ' + err, 'error');
      }
    });
  }

  // Click handler to copy IP (via copy button)
  const copyBtn = card.querySelector('.btn-copy-server-ip');
  const copyAction = async (e) => {
    e.stopPropagation();
    if (!serverIp) return;
    try {
      await navigator.clipboard.writeText(serverIp);
      showToast(`Copied ${serverIp}`, 'success');
    } catch {
      showToast('Failed to copy to clipboard', 'error');
    }
  };

  if (copyBtn) copyBtn.addEventListener('click', copyAction);

  // Delete server button
  const deleteBtn = card.querySelector('.btn-delete-server');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async e => {
      e.stopPropagation();
      if (!confirm(`Remove "${displayName}" from your server list?`)) return;
      const targetInstance = getModsTargetInstance();
      const directory = (targetInstance && targetInstance.directory) || (settings && settings.game_directory);
      try {
        await api.deleteServer(directory, serverIp);
        card.remove();
        showToast(`Removed ${displayName}`, 'success');
      } catch (err) {
        showToast('Failed to remove server: ' + err, 'error');
      }
    });
  }

  return card;
}

function isValidServerAddress(addr) {
  // host or host:port, optional [ipv6]:port. Hostname/IPv4 chars only otherwise.
  const m = addr.match(/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/);
  if (!m) return false;
  if (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return false;
  return true;
}

let addServerModalBound = false;
let addServerDirectory = null;

function setupAddServerModal() {
  if (addServerModalBound) return;
  const overlay = document.getElementById('add-server-overlay');
  if (!overlay) return;
  addServerModalBound = true;

  const nameInput = document.getElementById('add-server-input-name');
  const ipInput = document.getElementById('add-server-input-ip');
  const errEl = document.getElementById('add-server-error');
  const confirmBtn = document.getElementById('btn-confirm-add-server');
  const pvIcon = document.getElementById('add-server-preview-icon');
  const pvName = document.getElementById('add-server-preview-name');
  const pvIp = document.getElementById('add-server-preview-ip');

  const close = () => { overlay.classList.add('hidden'); pingToken++; clearTimeout(pingTimer); };
  const showError = (msg) => {
    errEl.textContent = msg || '';
    errEl.classList.toggle('hidden', !msg);
    ipInput.classList.toggle('is-invalid', !!msg);
  };
  const pvBox = pvIcon.closest('.add-server-preview');
  const pvMotd = document.getElementById('add-server-preview-motd');
  let pingTimer = null;
  let pingToken = 0;
  const setPreviewIcon = (favicon) => {
    pvIcon.classList.remove('is-loading');
    if (favicon) {
      pvIcon.innerHTML = '';
      const img = document.createElement('img');
      img.alt = '';
      img.src = favicon;
      img.onerror = () => { pvIcon.textContent = '?'; pvBox.classList.remove('is-found'); };
      pvIcon.appendChild(img);
      pvBox.classList.add('is-found');
    } else {
      pvIcon.textContent = '?';
      pvBox.classList.remove('is-found');
    }
  };
  // Looks the server up (same ping the server list uses) so the preview
  // shows its real icon; falls back to "?" when it has none / is offline.
  const schedulePing = () => {
    clearTimeout(pingTimer);
    const ip = ipInput.value.trim();
    const token = ++pingToken;
    pvMotd.textContent = '';
    if (!ip || !isValidServerAddress(ip)) { setPreviewIcon(null); return; }
    pvIcon.classList.add('is-loading');
    pingTimer = setTimeout(async () => {
      try {
        const status = await api.pingServer(ip);
        if (token !== pingToken) return;
        setPreviewIcon(status && status.online ? status.favicon : null);
        if (status && status.online && status.motd) {
          pvMotd.textContent = String(status.motd).replace(/§./g, '').replace(/\s+/g, ' ').trim();
        }
      } catch (_) {
        if (token === pingToken) setPreviewIcon(null);
      }
    }, 600);
  };
  const refreshPreview = () => {
    const n = nameInput.value.trim();
    const ip = ipInput.value.trim();
    pvName.textContent = n || ip || 'Minecraft Server';
    pvIp.textContent = ip || 'Enter an address';
    if (errEl && !errEl.classList.contains('hidden')) showError('');
  };
  nameInput.addEventListener('input', refreshPreview);
  ipInput.addEventListener('input', () => { refreshPreview(); schedulePing(); });

  document.getElementById('btn-close-add-server').addEventListener('click', close);
  document.getElementById('btn-cancel-add-server').addEventListener('click', close);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) close();
  });

  const submit = async () => {
    const name = nameInput.value.trim();
    const ip = ipInput.value.trim();
    if (!ip) { showError('Enter a server address.'); ipInput.focus(); return; }
    if (!isValidServerAddress(ip)) {
      showError('That doesn\'t look like a valid address (e.g. mc.example.com or 1.2.3.4:25565).');
      ipInput.focus();
      return;
    }
    confirmBtn.disabled = true;
    try {
      await api.addServer(addServerDirectory, name, ip);
      close();
      showToast(`Added server "${name || ip}"`, 'success');
      await loadServersGrid();
    } catch (err) {
      showToast('Failed to add server: ' + err, 'error');
    } finally {
      confirmBtn.disabled = false;
    }
  };
  confirmBtn.addEventListener('click', submit);
  [nameInput, ipInput].forEach(inp => inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
  }));

  overlay._reset = () => {
    nameInput.value = '';
    ipInput.value = '';
    showError('');
    refreshPreview();
    schedulePing();
  };
}

async function openAddServerModal() {
  const targetInstance = getModsTargetInstance();
  if (!targetInstance) {
    showToast('Please select an instance first', 'error');
    return;
  }
  setupAddServerModal();
  const overlay = document.getElementById('add-server-overlay');
  if (!overlay) return;
  addServerDirectory = targetInstance.directory || (settings && settings.game_directory);
  const sub = document.getElementById('add-server-subtitle');
  if (sub) sub.textContent = `Add to "${targetInstance.name || targetInstance.version_id}"`;
  overlay._reset();
  overlay.classList.remove('hidden');
  setTimeout(() => document.getElementById('add-server-input-name')?.focus(), 50);
}

// ── Screenshots ──────────────────────────────────────────────────────────
// Screenshots get their own grid layout (image tiles instead of the mod
// list rows) since there's no name/version/toggle to show — just the
// image, its filename, and copy/delete on hover.
function updateScreenshotsCount(total, targetInstance) {
  const countEl = document.getElementById('mods-count');
  if (!countEl) return;
  const label = targetInstance ? ` for ${targetInstance.name || targetInstance.version_id}` : '';
  countEl.textContent = `${total} screenshot${total !== 1 ? 's' : ''}${label}`;
}

function updateScreenshotsCountFromGrid() {
  const grid = document.getElementById('mods-grid');
  if (!grid) return;
  const total = grid.querySelectorAll('.screenshot-card').length;
  const visible = grid.querySelectorAll('.screenshot-card:not(.search-hidden)').length;
  updateScreenshotsCount(visible === total ? total : `${visible} / ${total}`, getModsTargetInstance());
}

// path -> Promise<dataUrl>. Shared by the grid thumbnails and the lightbox
// so opening a screenshot that's already visible in the grid is instant
// instead of re-reading the file a second time.
//
// Capped at MAX_SCREENSHOT_CACHE_SIZE entries (LRU eviction): each Base64
// data-URL is typically 1–5 MB of text. Without a limit, a folder with
// hundreds of screenshots could push the WebKit process into the hundreds
// of megabytes permanently — the LRU cap keeps the footprint predictable.
const MAX_SCREENSHOT_CACHE_SIZE = 80;
const screenshotImageCache = new Map();

function getScreenshotImageDataUrl(path) {
  if (screenshotImageCache.has(path)) {
    // Refresh insertion order so recently-accessed entries are evicted last.
    const cached = screenshotImageCache.get(path);
    screenshotImageCache.delete(path);
    screenshotImageCache.set(path, cached);
    return cached;
  }
  const promise = api.readScreenshotImage(path).catch(e => {
    screenshotImageCache.delete(path); // let a later retry try again
    throw e;
  });
  screenshotImageCache.set(path, promise);
  // Evict the oldest entry (first in insertion order) when over the cap.
  if (screenshotImageCache.size > MAX_SCREENSHOT_CACHE_SIZE) {
    const oldestKey = screenshotImageCache.keys().next().value;
    screenshotImageCache.delete(oldestKey);
  }
  return promise;
}

function clearScreenshotImageCache() {
  screenshotImageCache.clear();
}

// Thumbnails load through a shared queue so at most SCREENSHOT_LOAD_CONCURRENCY
// reads are in flight together — high enough to load swiftly without saturating IPC.
let screenshotObserver = null;
function resetScreenshotObserver() {
  if (screenshotObserver) screenshotObserver.disconnect();
  screenshotObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      screenshotObserver.unobserve(entry.target);
      enqueueScreenshotLoad(entry.target, { priority: true });
    });
  }, { rootMargin: '600px' });
  return screenshotObserver;
}

const SCREENSHOT_LOAD_CONCURRENCY = 12;
let screenshotLoadQueue = [];
let screenshotLoadActive = 0;

// Adds a card to the shared load queue. `priority: true` (used when a
// card scrolls into view) jumps it to the front instead of the back.
function enqueueScreenshotLoad(card, opts) {
  if (card.dataset.loaded === '1' || card.dataset.queued === '1') return;
  card.dataset.queued = '1';
  if (opts && opts.priority) screenshotLoadQueue.unshift(card);
  else screenshotLoadQueue.push(card);
  pumpScreenshotLoadQueue();
}

function pumpScreenshotLoadQueue() {
  while (screenshotLoadActive < SCREENSHOT_LOAD_CONCURRENCY && screenshotLoadQueue.length) {
    const card = screenshotLoadQueue.shift();
    if (!card.isConnected) continue;
    screenshotLoadActive++;
    loadScreenshotThumbnail(card).finally(() => {
      screenshotLoadActive--;
      pumpScreenshotLoadQueue();
    });
  }
}

async function loadScreenshotThumbnail(card) {
  if (card.dataset.loaded === '1') return;
  const img = card.querySelector('img');
  const path = card.dataset.path;
  if (!img || !path) return;
  try {
    const dataUrl = await getScreenshotImageDataUrl(path);
    if (!card.isConnected) return;
    img.src = dataUrl;
    img.classList.add('loaded');
    card.dataset.loaded = '1';
  } catch (e) {
    if (!card.isConnected) return;
    console.error('Failed to load screenshot', path, e);
    markScreenshotCardBroken(card, e);
    card.dataset.loaded = '1';
  }
}

function markScreenshotCardBroken(card, reason) {
  card.classList.add('screenshot-broken');
  const img = card.querySelector('img');
  if (!img) return;
  const icon = document.createElement('div');
  icon.className = 'screenshot-broken-icon';
  icon.innerHTML = ICON_UNKNOWN_SVG;
  if (reason) icon.title = `Couldn't load this screenshot: ${reason}`;
  img.replaceWith(icon);
}

function createScreenshotCard(item, directory, allItems, index, globalIndex) {
  const card = document.createElement('div');
  card.className = 'screenshot-card glass-card card-appear';
  const delayMs = Math.min((index || 0) * 28, 220);
  card.style.setProperty('--card-stagger-delay', `${delayMs}ms`);
  card.addEventListener('animationend', () => {
    card.classList.remove('card-appear');
    card.style.removeProperty('--card-stagger-delay');
  }, { once: true });
  card.dataset.path = item.path || '';
  card.dataset.name = (item.file_name || '').toLowerCase();

  card.innerHTML = `
    <div class="screenshot-overlay">
      <div class="screenshot-name" title="${discoverEscape(item.file_name)}">${discoverEscape(item.file_name)}</div>
      <div class="screenshot-actions">
        <button type="button" class="btn-copy-screenshot" title="Copy image to clipboard">${ICON_COPY_SVG}</button>
        <button type="button" class="btn-danger-pill btn-delete-screenshot" title="Delete screenshot">🗑</button>
      </div>
    </div>
  `;

  // The <img> starts empty — read_screenshot_image() is only invoked once
  // the card scrolls into view (see resetScreenshotObserver). Its bytes
  // come back as a data: URL rather than an asset://-protocol path: a
  // screenshot lives wherever the user's real instance folder is (spaces,
  // non-English usernames, unusual drives/mounts), and pointing an <img>
  // straight at that via convertFileSrc was what made the thumbnail never
  // actually load even though the card rendered fine. Reading the bytes
  // ourselves sidesteps that path entirely.
  const img = document.createElement('img');
  img.alt = '';
  img.decoding = 'async';
  card.prepend(img);
  (screenshotObserver || resetScreenshotObserver()).observe(card);

  card.addEventListener('click', (e) => {
    if (e.target.closest('.screenshot-actions')) return;
    // Ctrl/Cmd+click selects (for bulk delete); a plain click opens the
    // full-size viewer instead of toggling selection.
    if (e.ctrlKey || e.metaKey) {
      card.classList.toggle('selected');
      updateDeleteSelectedState();
      return;
    }
    // Use globalIndex (real position in the full shotScrollItems list) so
    // prev/next in the lightbox works correctly with infinite scroll pages.
    openScreenshotLightbox(allItems, (globalIndex !== undefined) ? globalIndex : index);
  });

  card.querySelector('.btn-copy-screenshot').addEventListener('click', async (ev) => {
    ev.stopPropagation();
    try {
      const dataUrl = await getScreenshotImageDataUrl(item.path);
      const resp = await fetch(dataUrl);
      const blob = await resp.blob();
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
      } else {
        throw new Error('Clipboard image copy is not supported here');
      }
      showToast('Screenshot copied to clipboard', 'success');
    } catch (e) {
      showToast('Failed to copy image: ' + e, 'error');
    }
  });

  card.querySelector('.btn-delete-screenshot').addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const ok = await deleteScreenshotWithConfirm(item);
    if (!ok) return;
    card.remove();
    updateDeleteSelectedState();
    updateScreenshotsCountFromGrid();
  });

  return card;
}

// Shared by the grid's per-card delete button and the lightbox's delete
// button — confirms, calls the API, and clears the image cache. Returns
// true on success so each caller can do its own bit of cleanup (removing
// a grid card vs. advancing the lightbox to the next image).
async function deleteScreenshotWithConfirm(item) {
  const proceed = await showConfirmDialog({
    type: 'delete',
    title: 'Delete Screenshot',
    message: `Are you sure you want to delete "${item.file_name}"?`,
    confirmText: 'Delete',
    isDanger: true,
  });
  if (!proceed) return false;
  try {
    await api.deleteScreenshot(item.path);
    screenshotImageCache.delete(item.path);
    showToast('Screenshot deleted', 'success');
    return true;
  } catch (e) {
    showToast(String(e), 'error');
    return false;
  }
}

// ── Screenshot lightbox ──────────────────────────────────────────────────
// A single overlay reused across opens; built once on first use rather
// than living in index.html since it's just an image + prev/next/close.
let screenshotLightboxEl = null;
let screenshotLightboxItems = [];
let screenshotLightboxIndex = 0;

function ensureScreenshotLightbox() {
  if (screenshotLightboxEl) return screenshotLightboxEl;
  const el = document.createElement('div');
  el.className = 'screenshot-lightbox hidden';
  el.innerHTML = `
    <div class="screenshot-lightbox-stage">
      <img class="screenshot-lightbox-img" alt="" decoding="async" />
      <div class="screenshot-lightbox-status">Loading…</div>
    </div>
    <button type="button" class="screenshot-lightbox-nav screenshot-lightbox-prev" title="Previous (←)">${ICON_CHEVRON_LEFT_SVG}</button>
    <button type="button" class="screenshot-lightbox-nav screenshot-lightbox-next" title="Next (→)">${ICON_CHEVRON_RIGHT_SVG}</button>
    <div class="screenshot-lightbox-bottom">
      <div class="screenshot-lightbox-caption"></div>
      <div class="screenshot-lightbox-toolbar">
        <button type="button" class="screenshot-lightbox-copy">${ICON_COPY_SVG}Copy</button>
        <button type="button" class="screenshot-lightbox-delete">${ICON_TRASH_SVG}Delete</button>
        <button type="button" class="screenshot-lightbox-close" title="Close (Esc)">${ICON_CLOSE_SVG}Close</button>
      </div>
    </div>
  `;
  // Lives inside #app rather than directly on <body> — #app is its own
  // stacking context (isolation: isolate + transform), so nesting the
  // lightbox here means its z-index only has to beat #app's other
  // children instead of burying #custom-titlebar (z-index 99999), which
  // sits in that same context. That's what keeps the window's
  // minimize/maximize/close buttons visible and clickable over a
  // screenshot preview.
  const appEl = document.getElementById('app') || document.body;
  appEl.appendChild(el);

  el.addEventListener('click', (e) => {
    // Close on a click that lands on the dim backdrop or the stage area
    // around the image, but not on the image itself or any button
    // (those have their own handlers with stopPropagation).
    if (e.target === el || e.target.classList.contains('screenshot-lightbox-stage')) {
      closeScreenshotLightbox();
    }
  });
  el.querySelector('.screenshot-lightbox-close').addEventListener('click', closeScreenshotLightbox);
  el.querySelector('.screenshot-lightbox-prev').addEventListener('click', (e) => { e.stopPropagation(); stepScreenshotLightbox(-1); });
  el.querySelector('.screenshot-lightbox-next').addEventListener('click', (e) => { e.stopPropagation(); stepScreenshotLightbox(1); });

  el.querySelector('.screenshot-lightbox-copy').addEventListener('click', async (e) => {
    e.stopPropagation();
    const item = screenshotLightboxItems[screenshotLightboxIndex];
    if (!item) return;
    try {
      const dataUrl = await getScreenshotImageDataUrl(item.path);
      const resp = await fetch(dataUrl);
      const blob = await resp.blob();
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
      } else {
        throw new Error('Clipboard image copy is not supported here');
      }
      showToast('Screenshot copied to clipboard', 'success');
    } catch (err) {
      showToast('Failed to copy image: ' + err, 'error');
    }
  });

  el.querySelector('.screenshot-lightbox-delete').addEventListener('click', async (e) => {
    e.stopPropagation();
    const item = screenshotLightboxItems[screenshotLightboxIndex];
    if (!item) return;
    const ok = await deleteScreenshotWithConfirm(item);
    if (!ok) return;
    removeScreenshotFromLightbox(item.path);
  });

  document.addEventListener('keydown', (e) => {
    if (screenshotLightboxEl.classList.contains('hidden')) return;
    if (e.key === 'Escape') closeScreenshotLightbox();
    else if (e.key === 'ArrowLeft') stepScreenshotLightbox(-1);
    else if (e.key === 'ArrowRight') stepScreenshotLightbox(1);
  });

  screenshotLightboxEl = el;
  return el;
}

// After a delete from inside the lightbox: drop the item from the
// lightbox's own list and from the grid, then move on to the next image
// (or the new item that slides into the same index, or close if that was
// the last screenshot) instead of just closing the preview.
function removeScreenshotFromLightbox(path) {
  const removedIndex = screenshotLightboxItems.findIndex((it) => it.path === path);
  if (removedIndex !== -1) screenshotLightboxItems.splice(removedIndex, 1);

  const grid = document.getElementById('mods-grid');
  const gridCard = grid && Array.from(grid.querySelectorAll('.screenshot-card')).find((c) => c.dataset.path === path);
  if (gridCard) gridCard.remove();
  updateDeleteSelectedState();
  updateScreenshotsCountFromGrid();

  if (screenshotLightboxItems.length === 0) {
    closeScreenshotLightbox();
    return;
  }
  if (screenshotLightboxIndex >= screenshotLightboxItems.length) {
    screenshotLightboxIndex = screenshotLightboxItems.length - 1;
  }
  renderScreenshotLightbox();
}

function openScreenshotLightbox(items, index) {
  screenshotLightboxItems = items || [];
  screenshotLightboxIndex = index || 0;
  const el = ensureScreenshotLightbox();
  el.classList.remove('hidden');
  document.body.classList.add('screenshot-lightbox-open');
  document.getElementById('custom-titlebar')?.style.setProperty('display', 'none', 'important');
  renderScreenshotLightbox();
}

function closeScreenshotLightbox() {
  if (!screenshotLightboxEl) return;
  screenshotLightboxEl.classList.add('hidden');
  document.body.classList.remove('screenshot-lightbox-open');
  document.getElementById('custom-titlebar')?.style.removeProperty('display');
  const img = screenshotLightboxEl.querySelector('.screenshot-lightbox-img');
  if (img) img.src = '';
}

function stepScreenshotLightbox(delta) {
  if (!screenshotLightboxItems.length) return;
  screenshotLightboxIndex = (screenshotLightboxIndex + delta + screenshotLightboxItems.length) % screenshotLightboxItems.length;
  renderScreenshotLightbox();
}

async function renderScreenshotLightbox() {
  const el = screenshotLightboxEl;
  if (!el) return;
  const item = screenshotLightboxItems[screenshotLightboxIndex];
  const img = el.querySelector('.screenshot-lightbox-img');
  const status = el.querySelector('.screenshot-lightbox-status');
  const caption = el.querySelector('.screenshot-lightbox-caption');
  const prevBtn = el.querySelector('.screenshot-lightbox-prev');
  const nextBtn = el.querySelector('.screenshot-lightbox-next');
  const hasMultiple = screenshotLightboxItems.length > 1;
  if (prevBtn) prevBtn.style.display = hasMultiple ? '' : 'none';
  if (nextBtn) nextBtn.style.display = hasMultiple ? '' : 'none';
  if (!item) return;

  const myRequestIndex = screenshotLightboxIndex;
  img.src = '';
  img.classList.remove('loaded');
  if (status) { status.textContent = 'Loading…'; status.classList.remove('hidden'); }
  if (caption) {
    caption.textContent = item.file_name || '';
    caption.title = item.file_name || '';
  }

  try {
    const dataUrl = await getScreenshotImageDataUrl(item.path);
    // The user may have already stepped to a different image while this
    // was in flight — don't let a slow load stomp on what's shown now.
    if (screenshotLightboxIndex !== myRequestIndex || el.classList.contains('hidden')) return;
    img.src = dataUrl;
    img.classList.add('loaded');
    if (status) status.classList.add('hidden');
  } catch (e) {
    if (screenshotLightboxIndex !== myRequestIndex || el.classList.contains('hidden')) return;
    console.error('Failed to load screenshot', item.path, e);
    if (status) { status.textContent = `Failed to load this screenshot: ${e}`; status.classList.remove('hidden'); }
  }
}

// ── Screenshot infinite-scroll state ──────────────────────────────────────
// Instead of dumping every card into the DOM at once (which freezes the UI
// for large folders), we render one page at a time and append the next page
// automatically when the user scrolls near the bottom.
const SCREENSHOT_PAGE_SIZE = 24;
let shotScrollItems  = [];   // full sorted list from the backend
let shotScrollDir    = '';   // directory they came from
let shotScrollOffset = 0;    // how many cards have been rendered so far
let shotScrollSentinel = null; // IntersectionObserver that fires the next page

function disposeShotScroll() {
  if (shotScrollSentinel) { shotScrollSentinel.disconnect(); shotScrollSentinel = null; }
  shotScrollItems  = [];
  shotScrollDir    = '';
  shotScrollOffset = 0;
}

// Appends the next SCREENSHOT_PAGE_SIZE cards into `grid`.
// `myGeneration` lets us bail if the user switched away mid-flight.
function appendShotPage(grid, myGeneration) {
  if (myGeneration !== modsLoadGeneration) return;
  const start = shotScrollOffset;
  const end   = Math.min(start + SCREENSHOT_PAGE_SIZE, shotScrollItems.length);
  if (start >= shotScrollItems.length) return;

  // Remove the old sentinel so it doesn't fire again for the same card.
  if (shotScrollSentinel) { shotScrollSentinel.disconnect(); shotScrollSentinel = null; }

  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    // localIdx drives the card-appear stagger (resets per page so each batch
    // staggers nicely). i is the real global position passed to the lightbox
    // so prev/next navigate the full list correctly.
    const localIdx = i - start;
    frag.appendChild(createScreenshotCard(shotScrollItems[i], shotScrollDir, shotScrollItems, localIdx, i));
  }
  grid.appendChild(frag);
  shotScrollOffset = end;

  // Enqueue image loads for this page — first half gets priority so the
  // visible ones appear before the ones below the fold start loading.
  const allCards = grid.querySelectorAll('.screenshot-card');
  for (let i = start; i < end; i++) {
    const card = allCards[i];
    if (card) enqueueScreenshotLoad(card, (i - start) < 12 ? { priority: true } : undefined);
  }

  // If more remain, watch the last rendered card as a sentinel so the
  // next page loads before the user actually hits the very bottom.
  if (shotScrollOffset < shotScrollItems.length) {
    const cards = grid.querySelectorAll('.screenshot-card');
    const lastCard = cards[cards.length - 1];
    shotScrollSentinel = new IntersectionObserver((entries) => {
      if (!entries.some(e => e.isIntersecting)) return;
      appendShotPage(grid, myGeneration);
    }, { rootMargin: '400px' });
    shotScrollSentinel.observe(lastCard);
  }
}

async function loadScreenshotsGrid(auto) {
  if (!settings) return;
  const myGeneration = modsLoadGeneration;
  const grid = document.getElementById('mods-grid');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  const subpanel = document.getElementById('modpack-mods-subpanel');
  if (!grid) return;
  if (subpanel) subpanel.classList.add('hidden');
  grid.classList.add('screenshots-mode');

  const hasShotCards = !!grid.querySelector('.screenshot-card');

  // Show shimmer skeleton tiles immediately — the overlay spinner has a
  // 220ms debounce that makes it feel like nothing happened. Skeletons
  // appear on the very next frame with zero delay.
  if (!(auto && hasShotCards)) {
    disposeShotScroll();
    grid.innerHTML = '';
    const skFrag = document.createDocumentFragment();
    for (let s = 0; s < SCREENSHOT_PAGE_SIZE; s++) {
      const sk = document.createElement('div');
      sk.className = 'screenshot-skeleton';
      skFrag.appendChild(sk);
    }
    grid.appendChild(skFrag);
  }

  const targetInstance = getModsTargetInstance();
  const directory = targetInstance ? (targetInstance.directory || settings.game_directory) : settings.game_directory;

  // Let the skeletons breathe for 300 ms before firing the IPC call —
  // this gives a smooth "loading" feel instead of a jarring instant swap.
  // Skip the wait on silent auto-refreshes (hasShotCards = true) so
  // background reloads don't flicker. Bail if the user already switched away.
  if (!auto || !hasShotCards) {
    await new Promise(r => setTimeout(r, 300));
    if (myGeneration !== modsLoadGeneration) return;
  }

  try {
    const items = await api.listScreenshots(directory);
    if (myGeneration !== modsLoadGeneration) return;

    const shotSig = 'shot|' + directory + '|' + items.map(it => `${it.path}|${it.modified_ms || 0}|${it.size_bytes || 0}`).join('\n');
    if (auto && hasShotCards && shotSig === modsGridSignature) return;
    modsGridSignature = shotSig;

    resetScreenshotObserver();
    screenshotLoadQueue = [];
    disposeShotScroll();

    if (items.length === 0) {
      grid.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `<span class="empty-icon">${ICON_EMPTY_BOX_SVG}</span><span>No screenshots yet</span>`;
      grid.appendChild(empty);
      if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
      updateScreenshotsCount(0, targetInstance);
      filterMods();
      return;
    }

    // Seed the infinite-scroll state and render the first page only.
    // Subsequent pages are appended automatically as the user scrolls.
    shotScrollItems = items;
    shotScrollDir   = directory;
    grid.innerHTML  = '';
    updateScreenshotsCount(items.length, targetInstance);
    appendShotPage(grid, myGeneration);

    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
    filterMods();
  } catch (e) {
    grid.innerHTML = `<div class="empty-state"><span style="color:var(--danger)">${e}</span></div>`;
    if (deleteSelectedBtn) deleteSelectedBtn.classList.add('hidden');
  }
}



function initMods() {
  const modsInstanceSel = document.getElementById('mods-instance-select');
  if (modsInstanceSel) {
    modsInstanceSel.addEventListener('change', (event) => {
      const selected = event.target.value;
      if (selected && selected !== selectedInstanceId) {
        selectInstance(selected);
      } else {
        loadMods();
      }
      checkSelectedInstanceForUpdates().catch(e => console.error('Update check failed', e));
    });
  }

  const normalTabBtn = document.getElementById('btn-mods-view-normal');
  const modpackTabBtn = document.getElementById('btn-mods-view-modpack');
  const switchModsView = (view) => {
    activeModsView = view;
    showModsTabLoading();
    Promise.resolve(loadMods()).catch(() => {}).finally(() => hideModsTabLoading());
  };
  if (normalTabBtn) {
    normalTabBtn.addEventListener('click', () => {
      if (activeModsView !== 'normal') switchModsView('normal');
    });
  }
  if (modpackTabBtn) {
    modpackTabBtn.addEventListener('click', () => {
      switchModsView(activeModsView !== 'modpack' ? 'modpack' : 'normal');
    });
  }

  const searchInput = document.getElementById('mods-search');
  if (searchInput) {
    searchInput.addEventListener('input', filterMods);
  }
  const btnOpenMods = document.getElementById('btn-open-mods');
  if (btnOpenMods) {
    btnOpenMods.addEventListener('click', async () => {
      if (!settings) settings = await api.getSettings().catch(() => null);
      const directory = getModsTargetDirectory();
      try {
        if (activeContentType === 'resourcepack' || activeContentType === 'shaderpack') {
          await api.openPacksFolder(directory, activeContentType);
        } else if (activeContentType === 'world') {
          await api.openWorldsFolder(directory);
        } else if (activeContentType === 'server') {
          // Open game directory where servers.dat lives
          await api.openInstanceFolder(directory);
        } else if (activeContentType === 'screenshot') {
          await api.openScreenshotsFolder(directory);
        } else {
          await api.openModsFolder(directory);
        }
      } catch (e) {
        showToast('Failed to open folder: ' + e, 'error');
      }
    });
  }

  const exportModsBtn = document.getElementById('btn-export-mods');
  if (exportModsBtn) exportModsBtn.addEventListener('click', () => openExportModsOverlay());

  const importModsBtn = document.getElementById('btn-import-mods');
  if (importModsBtn) importModsBtn.addEventListener('click', () => startImportMods());

  const addServerBtn = document.getElementById('btn-add-server');
  if (addServerBtn) addServerBtn.addEventListener('click', () => openAddServerModal());

  const deleteSelectedBtn = document.getElementById('btn-delete-selected-mods');
  if (deleteSelectedBtn) {
    deleteSelectedBtn.addEventListener('click', async () => {
      const selected = Array.from(document.querySelectorAll('.mod-card.selected, .screenshot-card.selected, .world-card.selected'));
      if (selected.length === 0) return;
      const unitLabel = contentKindLabel(activeContentType);
      const unitLabelCap = unitLabel.replace(/\b\w/g, c => c.toUpperCase());
      const proceed = await showConfirmDialog({
        type: 'delete',
        title: `Delete Selected ${unitLabelCap}s`,
        message: `Are you sure you want to delete ${selected.length} selected ${unitLabel}(s)?`,
        confirmText: `Delete ${selected.length} ${unitLabelCap}(s)`,
        isDanger: true,
      });
      if (!proceed) return;
      const directory = getModsTargetDirectory();
      const paths = selected.map(card => card.dataset.path).filter(Boolean);
      try {
        if (activeContentType === 'world') {
          await Promise.all(paths.map(path => api.deleteWorld(path)));
        } else {
          await Promise.all(paths.map(path => api.deleteMod(directory, path)));
        }
        await loadMods();
        showToast(`Deleted ${paths.length} ${unitLabel}(s)`, 'success');
      } catch (e) {
        showToast(String(e), 'error');
      }
    });
  }

  const checkSelectedBtn = document.getElementById('btn-check-selected-mods');
  if (checkSelectedBtn) checkSelectedBtn.addEventListener('click', () => checkUpdatesForPaths(getSelectedUpdatablePaths()));
  const updateSelectedBtn = document.getElementById('btn-update-selected-mods');
  if (updateSelectedBtn) updateSelectedBtn.addEventListener('click', () => updateSelectedContent());

  const clearSelectionBtn = document.getElementById('btn-clear-selection');
  if (clearSelectionBtn) clearSelectionBtn.addEventListener('click', () => {
    document.querySelectorAll('#mods-grid .selected').forEach(c => c.classList.remove('selected'));
    updateDeleteSelectedState();
  });

  // Replaces the old manual Refresh button — the mods/packs/worlds list now keeps
  // itself up to date on its own while the Mods tab is open.
  setInterval(() => {
    if (document.hidden) return;
    if (getActiveTabId() !== 'mods' || !['mod', 'resourcepack', 'shaderpack', 'screenshot', 'world'].includes(activeContentType)) return;
    // A rebuild throws away every card (and the user's selection), so never do
    // it while something is selected.
    if (document.querySelector('#mods-grid .selected')) return;
    loadMods({ auto: true });
  }, MODS_AUTO_REFRESH_MS);

  initModsDragDrop();
}

// ── Drag & drop / browse-to-install mods ────────────────────────────────
// Every dropped or browsed path is sent to the backend, which opens each
// jar as a zip and only accepts it if it actually contains a Fabric,
// Quilt, or Forge mod manifest — junk files are rejected before anything
// touches disk.
async function installDroppedModPaths(paths) {
  if (!settings || !paths || paths.length === 0) return;
  const directory = getModsTargetDirectory();
  if (!directory) {
    showToast('Select an instance before adding mods', 'warning');
    return;
  }

  const jarPaths = paths.filter(p => p.toLowerCase().endsWith('.jar'));
  const rejectedUpfront = paths.length - jarPaths.length;
  if (jarPaths.length === 0) {
    showToast('Only .jar files can be added as mods', 'error');
    return;
  }

  try {
    const results = await api.installModFiles(jarPaths, directory);
    const installed = results.filter(r => r.success);
    const rejected = results.filter(r => !r.success);

    if (installed.length > 0) {
      await loadMods();
      // Give freshly-installed cards a brief highlight so it's obvious
      // which ones just landed, especially when several were dropped at once.
      const installedPaths = new Set(installed.map(r => r.modInfo?.path || r.mod_info?.path).filter(Boolean));
      document.querySelectorAll('.mod-card').forEach(card => {
        if (installedPaths.has(card.dataset.path)) {
          card.classList.add('mod-just-installed');
          setTimeout(() => card.classList.remove('mod-just-installed'), 1400);
        }
      });
      const names = installed.map(r => (r.modInfo || r.mod_info)?.name || r.sourceName || r.source_name).join(', ');
      showToast(
        installed.length === 1 ? `Added ${names}` : `Added ${installed.length} mods: ${names}`,
        'success'
      );
    }

    if (rejected.length > 0) {
      const lines = rejected.map(r => `${r.sourceName || r.source_name} — ${r.reason || 'not a recognized mod'}`);
      showToast(
        rejected.length === 1
          ? lines[0]
          : `${rejected.length} file(s) skipped:\n${lines.join('\n')}`,
        'error',
        rejected.length === 1 ? 'Not a mod' : 'Some files skipped'
      );
    }

    if (rejectedUpfront > 0) {
      showToast(`Ignored ${rejectedUpfront} non-.jar file(s)`, 'warning');
    }
  } catch (e) {
    showToast('Failed to install mod(s): ' + e, 'error');
  }
}

async function installDroppedPackPaths(paths, kind) {
  if (!settings || !paths || paths.length === 0) return;
  const directory = getModsTargetDirectory();
  if (!directory) {
    showToast(`Select an instance before adding ${kind === 'shaderpack' ? 'shader packs' : 'resource packs'}`, 'warning');
    return;
  }

  const zipPaths = paths.filter(p => p.toLowerCase().endsWith('.zip'));
  const rejectedUpfront = paths.length - zipPaths.length;
  if (zipPaths.length === 0) {
    showToast(`Only .zip files can be added as ${kind === 'shaderpack' ? 'shader packs' : 'resource packs'}`, 'error');
    return;
  }

  const unitName = kind === 'shaderpack' ? 'shader pack' : 'resource pack';
  const unitPlural = kind === 'shaderpack' ? 'shader packs' : 'resource packs';

  try {
    const results = await api.installPackFiles(zipPaths, directory, kind);
    const installed = results.filter(r => r.success);
    const rejected = results.filter(r => !r.success);

    if (installed.length > 0) {
      await loadMods();
      const installedPaths = new Set(installed.map(r => r.modInfo?.path || r.mod_info?.path).filter(Boolean));
      document.querySelectorAll('.mod-card').forEach(card => {
        if (installedPaths.has(card.dataset.path)) {
          card.classList.add('mod-just-installed');
          setTimeout(() => card.classList.remove('mod-just-installed'), 1400);
        }
      });
      const names = installed.map(r => (r.modInfo || r.mod_info)?.name || r.sourceName || r.source_name).join(', ');
      showToast(
        installed.length === 1 ? `Added ${names}` : `Added ${installed.length} ${unitPlural}: ${names}`,
        'success'
      );
    }

    if (rejected.length > 0) {
      const lines = rejected.map(r => `${r.sourceName || r.source_name} — ${r.reason || 'invalid archive'}`);
      showToast(
        rejected.length === 1
          ? lines[0]
          : `${rejected.length} file(s) skipped:\n${lines.join('\n')}`,
        'error',
        rejected.length === 1 ? `Not a valid ${unitName}` : 'Some files skipped'
      );
    }

    if (rejectedUpfront > 0) {
      showToast(`Ignored ${rejectedUpfront} non-.zip file(s)`, 'warning');
    }
  } catch (e) {
    showToast(`Failed to install ${unitPlural}: ` + e, 'error');
  }
}

async function installDroppedWorldPaths(paths) {
  if (!settings || !paths || paths.length === 0) return;
  const directory = getModsTargetDirectory();
  if (!directory) {
    showToast('Select an instance before adding worlds', 'warning');
    return;
  }

  // Accepts .zip archives or folder paths (directories)
  const validPaths = paths.filter(p => {
    const lower = p.toLowerCase();
    return lower.endsWith('.zip') || !lower.includes('.');
  });
  const rejectedUpfront = paths.length - validPaths.length;
  if (validPaths.length === 0) {
    showToast('Only .zip world archives or world folders can be added', 'error');
    return;
  }

  try {
    const results = await api.installWorldFiles(validPaths, directory);
    const installed = results.filter(r => r.success);
    const rejected = results.filter(r => !r.success);

    if (installed.length > 0) {
      await loadMods();
      const installedPaths = new Set(installed.map(r => r.worldInfo?.path || r.world_info?.path).filter(Boolean));
      document.querySelectorAll('.world-card').forEach(card => {
        if (installedPaths.has(card.dataset.path)) {
          card.classList.add('mod-just-installed');
          setTimeout(() => card.classList.remove('mod-just-installed'), 1400);
        }
      });
      const names = installed.map(r => (r.worldInfo || r.world_info)?.name || r.sourceName || r.source_name).join(', ');
      showToast(
        installed.length === 1 ? `Added world "${names}"` : `Added ${installed.length} worlds: ${names}`,
        'success'
      );
    }

    if (rejected.length > 0) {
      const lines = rejected.map(r => `${r.sourceName || r.source_name} — ${r.reason || 'not a valid world'}`);
      showToast(
        rejected.length === 1
          ? lines[0]
          : `${rejected.length} item(s) skipped:\n${lines.join('\n')}`,
        'error',
        rejected.length === 1 ? 'Not a valid world' : 'Some items skipped'
      );
    }

    if (rejectedUpfront > 0) {
      showToast(`Ignored ${rejectedUpfront} unsupported file(s)`, 'warning');
    }
  } catch (e) {
    showToast('Failed to install world(s): ' + e, 'error');
  }
}

function updateModsDragOverlayContent() {
  const titleEl = document.querySelector('#mods-drag-overlay .mods-drag-overlay-title');
  const subEl = document.querySelector('#mods-drag-overlay .mods-drag-overlay-sub');
  if (!titleEl || !subEl) return;

  switch (activeContentType) {
    case 'resourcepack':
      titleEl.textContent = 'Release to add resource packs';
      subEl.textContent = 'Each .zip file is checked for pack.mcmeta before installing';
      break;
    case 'shaderpack':
      titleEl.textContent = 'Release to add shader packs';
      subEl.textContent = 'Drop .zip shader packs to install directly into shaderpacks/';
      break;
    case 'world':
      titleEl.textContent = 'Release to add worlds';
      subEl.textContent = 'Drop world .zip archives or world folders containing level.dat';
      break;
    default:
      titleEl.textContent = 'Release to add mods';
      subEl.textContent = 'Each file is checked for a Fabric, Quilt, or Forge manifest first';
      break;
  }
}

function initModsDragDrop() {
  const overlay = document.getElementById('mods-drag-overlay');
  const modpackOverlay = document.getElementById('modpack-drag-overlay');

  // The webview's native browser drag/drop behavior (opening the dropped
  // file as if it were navigated to) fights with Tauri's own drag-drop
  // handling and can take the whole window down. Swallow it everywhere,
  // unconditionally, before Tauri's handling ever runs.
  ['dragover', 'drop'].forEach(evt => {
    window.addEventListener(evt, (e) => e.preventDefault());
  });

  // Tauri emits window-level drag events with the full OS file paths —
  // no browser File objects involved, so this works for arbitrarily large
  // jars/archives without reading them into memory on the frontend at all.
  let dragActive = false;
  const isContentTab = () => getActiveTabId() === 'mods';
  const isEligibleContentType = () => ['mod', 'resourcepack', 'shaderpack', 'world'].includes(activeContentType);

  const setDragActive = (on, paths) => {
    if (nativeDragOutActive) on = false;
    dragActive = on;
    const inContentTab = isContentTab() && isEligibleContentType();
    // Modpack overlay is global across tabs for .zip/.mrpack, EXCEPT when the
    // user is on the Content tab under resourcepack, shaderpack, or world (where
    // .zip files belong to that active content type instead).
    const canAcceptZipInTab = inContentTab && activeContentType !== 'mod';
    const modpack = on && !canAcceptZipInTab && (paths || []).some(p => isModpackFile(p));

    if (modpackOverlay) modpackOverlay.classList.toggle('active', modpack);

    if (overlay) {
      if (on && !modpack && inContentTab) {
        updateModsDragOverlayContent();
        overlay.classList.add('active');
      } else {
        overlay.classList.remove('active');
      }
    }
  };

  listen('tauri://drag-enter', (e) => setDragActive(true, e && e.payload && e.payload.paths));
  listen('tauri://drag-over', (e) => setDragActive(true, e && e.payload && e.payload.paths));
  listen('tauri://drag-leave', () => setDragActive(false));
  listen('tauri://drag-drop', (event) => {
    setDragActive(false);
    if (nativeDragOutActive) return; // our own card released over the launcher
    const paths = (event && event.payload && event.payload.paths) || [];
    if (paths.length === 0) return;

    const inContentTab = isContentTab() && isEligibleContentType();
    const canAcceptZipInTab = inContentTab && activeContentType !== 'mod';

    const modpackPaths = paths.filter(isModpackFile);
    if (modpackPaths.length > 0 && !canAcceptZipInTab) {
      // A modpack archive takes priority even if other files were dropped
      // alongside it — only the first one is imported at a time.
      if (creatorApi && creatorApi.openModpackImportSection) {
        creatorApi.openModpackImportSection(modpackPaths[0]);
      } else {
        openModpackImportOverlay(modpackPaths[0]);
      }
      return;
    }

    if (!isContentTab()) {
      if (paths.some(p => p.toLowerCase().endsWith('.jar'))) {
        showToast('Switch to the Mods tab to drop mod files', 'info');
      } else if (paths.some(p => p.toLowerCase().endsWith('.zip'))) {
        showToast('Switch to the Content tab to drop packs or worlds', 'info');
      }
      return;
    }

    if (activeContentType === 'mod') {
      installDroppedModPaths(paths);
    } else if (activeContentType === 'resourcepack' || activeContentType === 'shaderpack') {
      installDroppedPackPaths(paths, activeContentType);
    } else if (activeContentType === 'world') {
      installDroppedWorldPaths(paths);
    }
  });
}

// ── Modpack Extractor (drag/drop a .mrpack or CurseForge/generic .zip) ────
// Reads the pack's manifest (Modrinth `modrinth.index.json` or CurseForge
// `manifest.json`), installs the right Minecraft version + loader exactly
// like a normal "Create Instance" would, then lays the pack's own mods,
// config, resourcepacks, and saves on top of that instance's directory.
function isModpackFile(path) {
  const lower = (path || '').toLowerCase();
  return lower.endsWith('.mrpack') || lower.endsWith('.zip');
}

let modpackImportState = null; // { filePath, preview }
// True only while api.importModpack() is actually in flight — lets
// closeModpackImportOverlay() tell "closed while extracting" (minimize to
// the hidden-windows tray) apart from "closed because it's done"
// (nothing to reopen).
let modpackImportTaskRunning = false;
// This extractor's own card id in the downloads widget — gets exactly the
// same treatment (real byte-level percent, speed/ETA, per-file Files/log
// window) as the instance-install card, since the backend now downloads
// pack files through the same parallel downloader "Create Instance" uses.
const MODPACK_IMPORT_CARD_ID = '__modpack-import__';

async function openModpackImportOverlay(filePath) {
  const overlayEl = document.getElementById('modpack-import-overlay');
  const summaryText = document.getElementById('modpack-import-summary-text');
  const nameInput = document.getElementById('modpack-inst-name');
  const progressWrap = document.getElementById('modpack-import-progress-wrap');
  const confirmBtn = document.getElementById('btn-confirm-modpack-import');
  if (!overlayEl) return;

  modpackImportState = { filePath, preview: null };
  nameInput.value = '';
  progressWrap.classList.add('hidden');
  confirmBtn.disabled = false;
  summaryText.textContent = 'Reading modpack…';
  document.getElementById('modpack-dir-separated').checked = true;
  document.getElementById('modpack-dir-custom').checked = false;
  document.getElementById('modpack-dir-path').value = '';
  document.getElementById('modpack-dir-path-row').classList.add('hidden');
  overlayEl.classList.remove('hidden');

  try {
    const preview = await api.previewModpack(filePath);
    modpackImportState.preview = preview;
    const fileName = filePath.split(/[\\/]/).pop();
    let guessedName = (preview.name || fileName.replace(/\.(mrpack|zip)$/i, ''))
      .replace(/^\s*\[[^\]]+\]\s*/, '')
      .trim();
    if (!guessedName) guessedName = preview.name || fileName.replace(/\.(mrpack|zip)$/i, '');
    nameInput.value = guessedName;

    if (preview.format === 'generic') {
      summaryText.textContent = `${fileName} — no modpack manifest found (plain .zip). Only recognized folders (mods, config, resourcepacks, saves) will be extracted; you'll need to set the Minecraft version/loader yourself afterward.`;
    } else {
      const loaderPart = preview.loader && preview.loader !== 'vanilla'
        ? `${loaderLabel(preview.loader)}${preview.loader_version ? ' ' + preview.loader_version : ''}`
        : 'Vanilla';
      const formatLabel = preview.format === 'mrpack' ? 'Modrinth' : 'CurseForge';
      summaryText.textContent = `${formatLabel} modpack — ${preview.minecraft_version || '?'} · ${loaderPart} · ${preview.file_count} file(s)`;
    }
  } catch (e) {
    summaryText.textContent = 'Could not read this file: ' + e;
    confirmBtn.disabled = true;
  }
}

function closeModpackImportOverlay() {
  document.getElementById('modpack-import-overlay').classList.add('hidden');
  if (modpackImportTaskRunning) {
    // Extraction/install is still running in the background — keep the
    // window reachable from the hidden-windows tray instead of losing it.
    if (window.hwMinimize) window.hwMinimize('modpack-import-overlay', 'Modpack Extractor');
  } else {
    // Nothing running (never started, or already finished) — make sure
    // there's no stale tray entry left over from an earlier minimize.
    if (window.hwDone) window.hwDone('modpack-import-overlay');
  }
  modpackImportState = null;
}

async function confirmModpackImport() {
  if (!modpackImportState || modpackBusy()) return;
  activeModpackJob = document.getElementById('modpack-inst-name').value.trim() || 'Modpack';
  try {
    await runModpackImport();
  } finally {
    activeModpackJob = null;
  }
}

async function runModpackImport() {
  const nameInput = document.getElementById('modpack-inst-name');
  const name = nameInput.value.trim();
  if (!name) { showToast('Instance name is required', 'error'); return; }

  const useCustomDir = document.getElementById('modpack-dir-custom').checked;
  const customDir = document.getElementById('modpack-dir-path').value.trim();
  if (useCustomDir && !customDir) { showToast('Choose a custom directory', 'error'); return; }

  const confirmBtn = document.getElementById('btn-confirm-modpack-import');
  const progressWrap = document.getElementById('modpack-import-progress-wrap');
  const statusEl = document.getElementById('modpack-import-status');
  const barEl = document.getElementById('modpack-import-bar');
  confirmBtn.disabled = true;
  progressWrap.classList.remove('hidden');
  statusEl.textContent = 'Starting…';
  barEl.style.transform = 'scaleX(0)';

  // Minimize/hide the modpack extractor to the hidden windows tray immediately
  modpackImportTaskRunning = true;
  document.getElementById('modpack-import-overlay').classList.add('hidden');
  if (window.hwMinimize) window.hwMinimize('modpack-import-overlay', 'Modpack Extractor');

  const loader = modpackImportState.preview && modpackImportState.preview.loader;
  const zlibOk = await confirmZlibIfConflict(loader);
  if (!zlibOk) {
    modpackImportTaskRunning = false;
    if (window.hwDone) window.hwDone('modpack-import-overlay');
    confirmBtn.disabled = false;
    showToast('Modpack installation cancelled', 'info');
    return;
  }

  showToast(`Importing modpack "${name}"…`, 'info');

  // Give this extractor run its own card in the downloads widget, exactly
  // like kicking off an instance install does — same real percent/speed/
  // ETA, and a "Files" button opening the same live per-file log/status
  // view (this *is* the "log inspect" — every file the backend's real
  // downloader touches shows up here as it's reached, not a static line).
  if (dlWidgetGeneric) {
    dlWidgetGeneric.begin(MODPACK_IMPORT_CARD_ID, `Modpack: ${name}`, 'Reading modpack…', {
      determinate: true,
      withStats: true,
      icon: 'mod',
      onCancel: async () => {
        modpackImportTaskRunning = false;
        closeModpackImportOverlay();
        if (window.hwDone) window.hwDone('modpack-import-overlay');
        showToast(`Cancelled import of "${name}"`, 'info');
      },
    });
  }

  const unlisten = await api.onModpackImportProgress((e) => {
    const p = e.payload || {};
    const pct = Math.max(0, Math.min(100, p.percent || 0));
    statusEl.textContent = p.message || p.stage || '';
    barEl.style.transform = `scaleX(${pct / 100})`;

    if (!dlWidgetGeneric) return;
    const activeFiles = p.active_files || [];
    const fileLabel = activeFiles.length === 0
      ? ''
      : activeFiles.length === 1
        ? activeFiles[0].name
        : `${activeFiles[0].name} +${activeFiles.length - 1} more`;
    dlWidgetGeneric.update(
      MODPACK_IMPORT_CARD_ID,
      `Modpack: ${name}`,
      p.message || p.stage || '',
      pct,
      {
        file: fileLabel,
        speed: p.speed_bps ? fmtSpeed(p.speed_bps) : '—',
        eta: p.eta_seconds != null ? fmtEta(p.eta_seconds) : '—',
        downloaded: p.downloaded_bytes ? fmtBytes(p.downloaded_bytes) : '—',
      }
    );
    // Real concurrent per-file breakdown — same reconciliation the
    // instance-install card uses, so "Files" here shows exactly what the
    // downloader is doing right now instead of a single static status.
    if (p.stage === 'downloading') {
      dlWidgetGeneric.reconcileActiveFiles(MODPACK_IMPORT_CARD_ID, activeFiles);
    }
  });

  try {
    const result = await api.importModpack(
      modpackImportState.filePath,
      name,
      useCustomDir,
      useCustomDir ? customDir : null
    );
    await applyPendingModpackIcon(modpackImportState.filePath, result);
    modpackImportTaskRunning = false;
    closeModpackImportOverlay();
    await refreshInstances();
    renderInstanceList();
    if (result && result.instance && result.instance.version_id) {
      selectInstance(result.instance.version_id);
    }
    let msg = `Imported "${name}"`;
    if (result.failed_files && result.failed_files.length > 0) {
      msg += ` — ${result.failed_files.length} file(s) failed to download`;
    }
    if (result.unresolved_curseforge_mods) {
      msg += ` — ${result.unresolved_curseforge_mods} CurseForge mod(s) need to be added manually (via Discover)`;
    }
    showToast(msg, result.failed_files && result.failed_files.length > 0 ? 'warning' : 'success');
    if (dlWidgetGeneric) {
      dlWidgetGeneric.end(MODPACK_IMPORT_CARD_ID, true, `Imported "${name}"`);
    }
  } catch (e) {
    modpackImportTaskRunning = false;
    // Extraction failed — leave the window's own error state as-is for
    // whenever it's reopened, but there's nothing running anymore, so
    // drop it from the hidden-windows tray if it was minimized there.
    if (window.hwDone) window.hwDone('modpack-import-overlay');
    statusEl.textContent = 'Failed: ' + e;
    showToast('Failed to import modpack: ' + e, 'error');
    confirmBtn.disabled = false;
    if (dlWidgetGeneric) {
      dlWidgetGeneric.end(MODPACK_IMPORT_CARD_ID, false, 'Import failed');
    }
  } finally {
    if (typeof unlisten === 'function') unlisten();
  }
}

function initModpackImportOverlay() {
  const overlayEl = document.getElementById('modpack-import-overlay');
  if (!overlayEl) return;

  document.getElementById('btn-cancel-modpack-import').addEventListener('click', closeModpackImportOverlay);
  document.getElementById('btn-cancel-modpack-import-form').addEventListener('click', closeModpackImportOverlay);
  document.getElementById('btn-confirm-modpack-import').addEventListener('click', confirmModpackImport);

  const dirCustomRadio = document.getElementById('modpack-dir-custom');
  const dirSeparatedRadio = document.getElementById('modpack-dir-separated');
  const dirPathRow = document.getElementById('modpack-dir-path-row');
  const dirPathInput = document.getElementById('modpack-dir-path');
  const dirBrowseBtn = document.getElementById('modpack-dir-browse');

  const syncDirRowVisibility = () => dirPathRow.classList.toggle('hidden', !dirCustomRadio.checked);
  dirCustomRadio.addEventListener('change', syncDirRowVisibility);
  dirSeparatedRadio.addEventListener('change', syncDirRowVisibility);

  dirBrowseBtn.addEventListener('click', async () => {
    try {
      const picked = await window.__TAURI__.dialog.open({ directory: true, multiple: false });
      if (picked) {
        dirPathInput.value = sanitizePickedPath(Array.isArray(picked) ? picked[0] : picked);
        dirCustomRadio.checked = true;
        syncDirRowVisibility();
      }
    } catch (e) {
      showToast('Could not open folder picker: ' + e, 'error');
    }
  });
}

// ── Discover → "Install in custom directory" mini modal ───────────────────
// Opened from a modpack card's 3-dot menu. Just a directory field — the
// pack's own name is used as the instance name, same as a plain Download
// click, so there's no separate name/summary step to confirm here.
let discoverModpackDirState = null; // { hit, opt, downloadBtn }

function openDiscoverModpackDirOverlay(hit, versionSelect, downloadBtn) {
  const overlayEl = document.getElementById('discover-modpack-dir-overlay');
  if (!overlayEl) return;

  discoverModpackDirState = { hit, versionSelect, downloadBtn };
  document.getElementById('discover-modpack-dir-name').textContent = hit.title || '';
  
  // Reset directory choice to default
  const defaultRadio = document.getElementById('discover-modpack-dir-mode-default');
  const customRadio = document.getElementById('discover-modpack-dir-mode-custom');
  const defaultCard = document.getElementById('discover-modpack-dir-card-default');
  const customCard = document.getElementById('discover-modpack-dir-card-custom');
  const customRow = document.getElementById('discover-modpack-dir-custom-row');
  const dirPathInput = document.getElementById('discover-modpack-dir-path');

  if (defaultRadio) defaultRadio.checked = true;
  if (customRadio) customRadio.checked = false;
  if (defaultCard) defaultCard.classList.add('active');
  if (customCard) customCard.classList.remove('active');
  if (customRow) customRow.classList.add('hidden');
  if (dirPathInput) dirPathInput.value = '';

  const defaultHint = document.getElementById('discover-modpack-dir-default-hint');
  if (defaultHint && settings && settings.game_directory) {
    defaultHint.textContent = `Installed into ${settings.game_directory}`;
  }

  document.getElementById('discover-modpack-dir-progress-wrap').classList.add('hidden');
  document.getElementById('btn-confirm-discover-modpack-dir').disabled = false;
  overlayEl.classList.remove('hidden');
}

function closeDiscoverModpackDirOverlay() {
  document.getElementById('discover-modpack-dir-overlay').classList.add('hidden');
  discoverModpackDirState = null;
}

async function confirmDiscoverModpackDirInstall() {
  if (!discoverModpackDirState) return;
  const isCustom = document.getElementById('discover-modpack-dir-mode-custom')?.checked;
  const dirInput = document.getElementById('discover-modpack-dir-path');
  let customDir = null;
  if (isCustom) {
    customDir = dirInput ? dirInput.value.trim() : '';
    if (!customDir) {
      showToast('Please choose or browse for a custom directory', 'warning', 'Custom directory required');
      return;
    }
  }

  const { hit, versionSelect, downloadBtn } = discoverModpackDirState;
  const confirmBtn = document.getElementById('btn-confirm-discover-modpack-dir');
  const progressWrap = document.getElementById('discover-modpack-dir-progress-wrap');
  const statusEl = document.getElementById('discover-modpack-dir-status');
  const barEl = document.getElementById('discover-modpack-dir-bar');

  const target = currentDiscoverTargetInstance();
  const opt = await resolveDiscoverDownloadOption(hit, versionSelect, null, target);
  if (!opt) return;

  confirmBtn.disabled = true;
  progressWrap.classList.remove('hidden');
  statusEl.textContent = 'Starting…';
  barEl.style.transform = 'scaleX(0)';

  // Mirror the modpack extractor's progress bar while this modal is open
  const unlisten = await api.onModpackImportProgress((e) => {
    const p = e.payload || {};
    const pct = Math.max(0, Math.min(100, p.percent || 0));
    statusEl.textContent = p.message || p.stage || '';
    barEl.style.transform = `scaleX(${pct / 100})`;
  });

  try {
    await installDiscoverModpack(hit, opt, downloadBtn, customDir);
  } finally {
    if (typeof unlisten === 'function') unlisten();
    closeDiscoverModpackDirOverlay();
  }
}

function initDiscoverModpackDirOverlay() {
  const overlayEl = document.getElementById('discover-modpack-dir-overlay');
  if (!overlayEl) return;

  document.getElementById('btn-cancel-discover-modpack-dir').addEventListener('click', closeDiscoverModpackDirOverlay);
  document.getElementById('btn-cancel-discover-modpack-dir-form').addEventListener('click', closeDiscoverModpackDirOverlay);
  document.getElementById('btn-confirm-discover-modpack-dir').addEventListener('click', confirmDiscoverModpackDirInstall);

  const defaultCard = document.getElementById('discover-modpack-dir-card-default');
  const customCard = document.getElementById('discover-modpack-dir-card-custom');
  const defaultRadio = document.getElementById('discover-modpack-dir-mode-default');
  const customRadio = document.getElementById('discover-modpack-dir-mode-custom');
  const customRow = document.getElementById('discover-modpack-dir-custom-row');

  function setMode(mode) {
    if (mode === 'custom') {
      if (customRadio) customRadio.checked = true;
      if (defaultRadio) defaultRadio.checked = false;
      if (customCard) customCard.classList.add('active');
      if (defaultCard) defaultCard.classList.remove('active');
      if (customRow) customRow.classList.remove('hidden');
    } else {
      if (defaultRadio) defaultRadio.checked = true;
      if (customRadio) customRadio.checked = false;
      if (defaultCard) defaultCard.classList.add('active');
      if (customCard) customCard.classList.remove('active');
      if (customRow) customRow.classList.add('hidden');
    }
  }

  if (defaultCard) defaultCard.addEventListener('click', () => setMode('default'));
  if (customCard) customCard.addEventListener('click', () => setMode('custom'));

  document.getElementById('discover-modpack-dir-browse').addEventListener('click', async () => {
    try {
      const picked = await window.__TAURI__.dialog.open({ directory: true, multiple: false });
      if (picked) {
        document.getElementById('discover-modpack-dir-path').value = sanitizePickedPath(Array.isArray(picked) ? picked[0] : picked);
        setMode('custom');
      }
    } catch (e) {
      showToast('Could not open folder picker: ' + e, 'error');
    }
  });
}

// Reads the user's configured download concurrency (Settings → Performance
// & Java → Concurrent Downloads). Automatic mode uses 3, matching the
// backend's own default; manual mode is clamped to 1-16 the same way
// collectSettingsFromUI() clamps it when saving.
function getDownloadConcurrency() {
  if (!settings || settings.download_threads_auto !== false) return 3;
  const n = parseInt(settings.download_threads, 10);
  if (!Number.isFinite(n)) return 3;
  return Math.min(16, Math.max(1, n));
}

// Runs `worker(item, index)` over `items` with at most `concurrency` calls
// in flight at once, and resolves once every item has settled (success or
// failure — a failing worker should catch its own error if the caller needs
// to keep going, same as the sequential `for` loops this replaces). Order of
// completion isn't preserved, but each worker still knows its own index.
async function runWithConcurrency(items, concurrency, worker) {
  if (!items || items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency || 1, items.length));
  let nextIndex = 0;
  async function runNext() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      try {
        await worker(items[i], i);
      } catch (e) {
        // Workers are expected to handle their own errors (as the existing
        // sequential loops did); swallow here only as a last-resort guard
        // so one rejected promise can't stop the rest of the pool.
        console.error('Concurrent download task failed', e);
      }
    }
  }
  const runners = Array.from({ length: limit }, () => runNext());
  await Promise.all(runners);
}

// ── Mods toolbar actions (Check / Update / Fix) ─────────────────────────
// Thin wrapper around api.discoverDownload that also records the file in
// the download widget's per-card Files list (when a dlId + widget exist),
// so every process that downloads mods/files through here gets that
// breakdown for free without each call site managing it individually.
async function trackedDiscoverDownload(directory, projectType, fileUrl, fileName, dlId, displayName) {
  const trackedName = displayName || fileName;
  if (dlId && dlWidgetGeneric && dlWidgetGeneric.fileStart) dlWidgetGeneric.fileStart(dlId, trackedName);
  try {
    const result = await api.discoverDownload(directory, projectType, fileUrl, fileName, dlId);
    if (dlId && dlWidgetGeneric && dlWidgetGeneric.fileDone) dlWidgetGeneric.fileDone(dlId, trackedName, true);
    return result;
  } catch (e) {
    if (dlId && dlWidgetGeneric && dlWidgetGeneric.fileDone) dlWidgetGeneric.fileDone(dlId, trackedName, false);
    throw e;
  }
}

async function gatherContentForDirectory(directory, type) {
  try {
    if (type === 'resourcepack' || type === 'shaderpack') {
      return await api.listPacks(directory, type);
    }
    return await api.listMods(directory);
  } catch (e) {
    showToast(`Failed to list ${contentKindLabel(type)}s: ` + e, 'error');
    return [];
  }
}

async function gatherModsForDirectory(directory) {
  return gatherContentForDirectory(directory, 'mod');
}

// After downloading a mod's new version, the old jar is still sitting in the
// mods folder under its old filename (a new download doesn't overwrite it
// unless the filename happens to match exactly) — this removes it so an
// "update" doesn't just leave both versions installed side by side.
async function deleteOldModFileIfReplaced(directory, oldPath, newFilename) {
  if (!oldPath) return;
  const oldFilename = oldPath.split(/[/\\]/).pop();
  if (oldFilename === newFilename) return; // same file, nothing stale to remove
  try {
    await api.deleteMod(directory, oldPath);
  } catch (e) {
    console.error('Failed to remove old mod version', oldPath, e);
  }
}

// Identifies each installed mod by the SHA-1 hash of its jar (the same
// method Modrinth's own /version_files endpoint is built for, and what
// identify_mods_by_hash already uses for icons) rather than a fuzzy
// name search. This matters for two reasons that were previously causing
// real bugs:
//   1. A text search for "mod.name" can land on the wrong Modrinth project
//      (or the right project's page ranked below an unrelated one with a
//      similar name), so the "latest version" being compared against
//      wasn't necessarily even the same mod that's installed.
//   2. Comparing that possibly-wrong "latest" against the version string
//      baked into the jar's own metadata (fabric.mod.json / mods.toml) is
//      unreliable on its own too — some builds ship literal placeholders
//      like "${version}" or inconsistent "v" prefixes there.
// Hash identification pins the exact installed file to its exact Modrinth
// project + version, so the comparison is between two values Modrinth
// itself reports for that project — which is what actually fixes updated
// mods still showing as outdated on the next check.
async function checkUpdatesForContent(directory, instance, type, onlyPaths) {
  let items = await gatherContentForDirectory(directory, type);
  if (onlyPaths) items = items.filter(m => onlyPaths.has(m.path));
  const withHash = items.filter(m => m.sha1);
  if (withHash.length === 0) return [];

  // Loader filtering only makes sense for mods — resource packs and shader
  // packs aren't loader-specific.
  const loaderFilter = (type === 'mod' && instance && instance.loader) ? instance.loader.toLowerCase() : null;
  const gameVersion = instance && instance.minecraft_version ? instance.minecraft_version : null;

  let lookup;
  try {
    lookup = await api.identifyModsByHash(withHash.map(m => m.sha1));
  } catch (e) {
    console.error('Hash identification failed', e);
    // A targeted check must not report "no updates" when it never ran.
    if (onlyPaths) throw e;
    return [];
  }

  const updatable = [];
  for (const mod of withHash) {
    const match = lookup[mod.sha1];
    // No match means Modrinth doesn't recognize this exact file (not on
    // Modrinth, or a build we can't confidently pin) — skip rather than
    // fall back to a guess that could point at the wrong project.
    if (!match || !match.project_id) continue;
    try {
      const versions = await api.discoverGetVersions(match.project_id, loaderFilter, gameVersion);
      if (!versions || versions.length === 0) continue;
      const latest = versions[0];
      const primary = (latest.files && latest.files.find(f => f.primary)) || (latest.files && latest.files[0]);
      if (!primary) continue;
      const installedVersionNumber = String(match.version_number || '').trim();
      const latestVersionNumber = String(latest.version_number || '').trim();
      if (installedVersionNumber !== latestVersionNumber) {
        updatable.push({ mod, project: { project_id: match.project_id }, latest, file: primary });
      }
    } catch (e) {
      // ignore per-mod errors
    }
  }
  return updatable;
}

async function checkUpdatesForMods(directory, instance) {
  return checkUpdatesForContent(directory, instance, 'mod');
}

// Strips version numbers / mc-version / loader tags so "sodium-fabric-mc1.20.1-0.5.8.jar"
// and "sodium-0.5.9.jar" normalize to the same key for dedupe grouping.
function normalizeModKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\.jar(\.disabled)?$/, '')
    .replace(/\b(fabric|forge|neoforge|quilt)\b/g, '')
    .replace(/\bmc ?1\.\d+(\.\d+)?\b/g, '')
    .replace(/v?\d+(\.\d+){1,3}[a-z0-9-]*/gi, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Best-effort semantic-ish version compare: higher numeric segments win,
// falling back to string comparison for non-numeric version strings.
function compareModVersions(a, b) {
  const pa = String(a || '').match(/\d+/g);
  const pb = String(b || '').match(/\d+/g);
  if (pa && pb) {
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const na = parseInt(pa[i] || '0', 10);
      const nb = parseInt(pb[i] || '0', 10);
      if (na !== nb) return na - nb;
    }
    return 0;
  }
  return String(a || '').localeCompare(String(b || ''));
}

// Groups installed mods with matching normalized names, keeps the newest
// version enabled, and deletes the rest.
async function dedupeMods(directory) {
  const mods = await gatherModsForDirectory(directory);
  const groups = new Map();
  for (const mod of mods) {
    if (!mod.enabled) continue; // don't touch mods already disabled
    const key = normalizeModKey(mod.name || mod.file_name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(mod);
  }

  let deletedCount = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => compareModVersions(a.version, b.version));
    const keep = group[group.length - 1];
    for (const mod of group) {
      if (mod === keep) continue;
      try {
        await api.deleteMod(directory, mod.path);
        deletedCount++;
      } catch (e) {
        console.error('Failed to delete duplicate mod', mod.file_name, e);
      }
    }
  }
  return deletedCount;
}

// For each installed mod, resolve it on Modrinth, look at its best-matching
// version's required dependencies, and download any that aren't already
// present in the mods folder.
async function installMissingDependencies(directory, instance, downloadId) {
  const mods = await gatherModsForDirectory(directory);
  const loaderFilter = instance && instance.loader ? instance.loader.toLowerCase() : null;
  const gameVersion = instance && instance.minecraft_version ? instance.minecraft_version : null;
  const installedKeys = new Set(mods.map(m => normalizeModKey(m.name || m.file_name)));

  let installedCount = 0;
  const alreadyQueued = new Set();

  const cancelled = () => downloadId && dlWidgetGeneric && dlWidgetGeneric.isCancelled(downloadId);

  // Resolving each mod's dependencies (and downloading any missing ones)
  // is independent per mod, so several mods are processed at once
  // (Settings → Performance & Java → Concurrent Downloads, default 3)
  // instead of strictly one-at-a-time. `alreadyQueued`'s check-then-add is
  // still safe here even though several workers share it: JS never
  // preempts between the `.has()` check and the `.add()` call below since
  // there's no `await` between them, so two mods can never both start
  // downloading the same shared dependency.
  await runWithConcurrency(mods, getDownloadConcurrency(), async (mod) => {
    if (cancelled()) return;
    try {
      const res = await api.discoverSearch(mod.name || '', 'mod', loaderFilter, gameVersion, null, null, null, false, 1, 1);
      if (!res || !res.hits || res.hits.length === 0) return;
      const hit = res.hits[0];
      const versions = await api.discoverGetVersions(hit.project_id, loaderFilter, gameVersion);
      if (!versions || versions.length === 0) return;
      const latest = versions[0];
      const required = (latest.dependencies || []).filter(d => d.dependency_type === 'required' && d.project_id);

      for (const dep of required) {
        if (cancelled()) break;
        if (alreadyQueued.has(dep.project_id)) continue;
        alreadyQueued.add(dep.project_id);

        let depProject;
        try {
          depProject = await api.discoverGetProject(dep.project_id);
        } catch (e) {
          continue; // couldn't resolve this dependency, skip it
        }
        const depKey = normalizeModKey(depProject.title);
        if (installedKeys.has(depKey)) continue; // already have it

        const depVersions = await api.discoverGetVersions(dep.project_id, loaderFilter, gameVersion);
        if (!depVersions || depVersions.length === 0) continue;
        const depLatest = depVersions[0];
        const primary = (depLatest.files || []).find(f => f.primary) || (depLatest.files || [])[0];
        if (!primary) continue;

        if (downloadId && dlWidgetGeneric) {
          dlWidgetGeneric.update(downloadId, undefined, `Downloading ${depProject.title}…`);
        }
        await trackedDiscoverDownload(directory, 'mod', primary.url, primary.filename, downloadId);
        installedKeys.add(depKey);
        installedCount++;
      }
    } catch (e) {
      console.error('Dependency check failed for', mod.name, e);
    }
  });
  return installedCount;
}

function openFixPanelRelative(btn, panel) {
  if (!btn || !panel) return;
  const rect = btn.getBoundingClientRect();
  panel.style.left = `${rect.left}px`;
  panel.style.top = `${rect.bottom + 8}px`;
}

// ── Fix Mods actions ──────────────────────────────────────────────
// Each of these is a standalone async function (used directly by its own
// toolbar button, and also chained together by "Fix Mods" below) so the
// primary Fix Mods action isn't just forwarding a click to another button
// — it used to `updateAllBtn.click()`, which silently did nothing whenever
// that button happened to be disabled (e.g. no update check had run yet).

async function runDisableIncompatible() {
  const target = getModsTargetInstance();
  if (!target) { showToast('No instance selected', 'warning'); return 0; }
  const directory = getModsTargetDirectory();
  const mods = await gatherModsForDirectory(directory);
  let disabled = 0;
  for (const mod of mods) {
    try {
      const modLoader = (mod.loader || '').toLowerCase();
      const instLoader = (target.loader || '').toLowerCase();
      if (!modLoader || !instLoader) continue;
      if (modLoader !== 'unknown' && instLoader !== '' && !modLoader.includes(instLoader)) {
        await api.toggleMod(directory, mod.path, false);
        disabled++;
      }
    } catch (e) { console.error(e); }
  }
  return disabled;
}

async function runInstallDeps(dlId) {
  const target = getModsTargetInstance();
  const directory = getModsTargetDirectory();
  return installMissingDependencies(directory, target, dlId);
}

async function runDedupe() {
  const directory = getModsTargetDirectory();
  return dedupeMods(directory);
}

async function runCheckUpdates() {
  const target = getModsTargetInstance();
  const directory = getModsTargetDirectory();
  return checkUpdatesForDirectory(directory, target, activeContentType);
}

document.addEventListener('DOMContentLoaded', () => {
  const checkBtn = document.getElementById('btn-check-updates');
  const fixBtn = document.getElementById('btn-fix-mods');
  const fixInline = document.getElementById('fix-mods-inline');
  const fixInstallDeps = document.getElementById('fix-install-deps');
  const fixDedupe = document.getElementById('fix-dedupe');
  const fixDisableIncompatible = document.getElementById('fix-disable-incompatible');

  if (checkBtn) {
    checkBtn.addEventListener('click', async () => {
      if (modsUpdateCheckBusy) return;
      setUpdateButtonsBusy(true);
      showToast('Checking for updates…', 'info');
      try {
        const up = await runCheckUpdates();
        showToast(up.length === 0 ? 'No updates found' : `${up.length} update(s) available`, up.length === 0 ? 'success' : 'info');
        // Update buttons are toggled in place by checkUpdatesForDirectory;
        // reconcile just picks up any list changes without a full redraw.
        await loadMods({ keepCards: true });
      } finally {
        setUpdateButtonsBusy(false);
      }
    });
  }

  const updateAllBtn = document.getElementById('btn-update-all');
  if (updateAllBtn) {
    updateAllBtn.addEventListener('click', async () => {
      if (modsUpdateCheckBusy) return;
      const ups = getPendingUpdates();
      if (ups.length === 0) { showToast('Nothing to update — run Updates first', 'info'); return; }
      setUpdateButtonsBusy(true);
      const dlId = genDlId('mods-update-all');
      if (dlWidgetGeneric) dlWidgetGeneric.begin(dlId, 'Downloading…', `Updating ${ups.length} item${ups.length === 1 ? '' : 's'}…`, { icon: 'update' });
      let updated = 0;
      setUpdateAllRunning(true, ups.length);
      try {
        updated = await runUpdateAll(ups, dlId);
        const failed = ups.length - updated;
        if (updated > 0) showToast(`Updated ${updated} item${updated === 1 ? '' : 's'}` + (failed > 0 ? `, ${failed} failed` : ''), failed > 0 ? 'warning' : 'success');
        else if (!(dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId))) showToast('Update failed', 'error');
        await loadMods({ keepCards: true });
      } catch (e) {
        showToast('Update All failed: ' + e, 'error');
      } finally {
        if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, updated > 0, updated > 0 ? `Updated ${updated}` : undefined);
        modsUpdateAllRunning = false;
        const uab = document.getElementById('btn-update-all');
        if (uab) uab.classList.remove('is-downloading');
        setUpdateButtonsBusy(false);
      }
    });
    refreshUpdateAllButton();
  }

  if (fixBtn && fixInline) {
    fixBtn.addEventListener('click', (e) => {
      const open = fixInline.classList.toggle('open');
      fixBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      fixInline.setAttribute('aria-hidden', open ? 'false' : 'true');
    });
    document.addEventListener('click', (e) => {
      if (!fixInline.contains(e.target) && e.target !== fixBtn && e.target !== document.getElementById('btn-fix-mods-run')) {
        fixInline.classList.remove('open');
        fixBtn.setAttribute('aria-expanded', 'false');
        fixInline.setAttribute('aria-hidden', 'true');
      }
    });
  }

  if (fixDisableIncompatible) {
    fixDisableIncompatible.addEventListener('click', async () => {
      if (fixInline) { fixInline.classList.remove('open'); fixInline.setAttribute('aria-hidden', 'true'); }
      const disabled = await runDisableIncompatible();
      await loadMods();
      showToast(`Disabled ${disabled} incompatible mod(s)`, disabled > 0 ? 'success' : 'info');
    });
  }

  if (fixInstallDeps) {
    fixInstallDeps.addEventListener('click', async () => {
      if (fixInline) { fixInline.classList.remove('open'); fixInline.setAttribute('aria-hidden', 'true'); }
      showToast('Checking for missing dependencies…', 'info');
      const dlId = genDlId('mods-deps');
      if (dlWidgetGeneric) dlWidgetGeneric.begin(dlId, 'Downloading dependencies…', 'Checking mods…', { icon: 'wrench' });
      let installed = 0;
      try {
        installed = await runInstallDeps(dlId);
        if (installed === 0) {
          showToast('No missing dependencies found', 'success');
        } else {
          showToast(`Installed ${installed} missing dependenc${installed === 1 ? 'y' : 'ies'}`, 'success');
        }
        await loadMods();
      } catch (e) {
        const cancelled = dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId);
        if (!cancelled) showToast('Failed to install dependencies: ' + e, 'error');
      } finally {
        if (dlWidgetGeneric) {
          dlWidgetGeneric.end(dlId, true, installed > 0 ? `Installed ${installed} dependenc${installed === 1 ? 'y' : 'ies'}` : 'Done');
        }
      }
    });
  }
  if (fixDedupe) {
    fixDedupe.addEventListener('click', async () => {
      if (fixInline) { fixInline.classList.remove('open'); fixInline.setAttribute('aria-hidden', 'true'); }
      try {
        const removed = await runDedupe();
        if (removed === 0) {
          showToast('No duplicate mods found', 'success');
        } else {
          showToast(`Deleted ${removed} duplicate mod(s)`, 'success');
        }
        await loadMods();
      } catch (e) {
        showToast('Failed to deduplicate mods: ' + e, 'error');
      }
    });
  }

  // "Fix Mods" — runs the full sequence: install missing dependencies,
  // delete duplicate mod files, disable mods that are for the wrong loader,
  // then check for updates and, if any are found, install them too. Each
  // step's own button only does that one step; this one chains all of them
  // so a single click gets an instance's mods folder into a clean state.
  const fixRunBtn = document.getElementById('btn-fix-mods-run');
  if (fixRunBtn) {
    fixRunBtn.addEventListener('click', async () => {
      if (fixInline) { fixInline.classList.remove('open'); fixInline.setAttribute('aria-hidden', 'true'); }
      if (modsUpdateCheckBusy) return;
      const directory = getModsTargetDirectory();
      if (!directory) { showToast('No instance selected', 'warning'); return; }

      fixRunBtn.disabled = true;
      const originalLabel = fixRunBtn.textContent;
      setUpdateButtonsBusy(true);
      const dlId = genDlId('fix-mods');
      if (dlWidgetGeneric) dlWidgetGeneric.begin(dlId, 'Fixing mods…', 'Installing missing dependencies…', { icon: 'wrench' });

      try {
        fixRunBtn.textContent = 'Installing deps…';
        const depsInstalled = await runInstallDeps(dlId).catch(e => { console.error(e); return 0; });

        fixRunBtn.textContent = 'Deduplicating…';
        if (dlWidgetGeneric) dlWidgetGeneric.update(dlId, undefined, 'Removing duplicate mods…');
        const deduped = await runDedupe().catch(e => { console.error(e); return 0; });

        fixRunBtn.textContent = 'Disabling incompatible…';
        if (dlWidgetGeneric) dlWidgetGeneric.update(dlId, undefined, 'Disabling incompatible mods…');
        const disabled = await runDisableIncompatible().catch(e => { console.error(e); return 0; });

        fixRunBtn.textContent = 'Checking updates…';
        if (dlWidgetGeneric) dlWidgetGeneric.update(dlId, undefined, 'Checking for updates…');
        const up = await runCheckUpdates().catch(e => { console.error(e); return []; });

        let updated = 0;
        if (up.length > 0) {
          fixRunBtn.textContent = `Updating ${up.length}…`;
          updated = await runUpdateAll(up, dlId).catch(e => { console.error(e); return 0; });
        }

        await loadMods({ keepCards: true });

        const parts = [];
        if (depsInstalled > 0) parts.push(`installed ${depsInstalled} dependenc${depsInstalled === 1 ? 'y' : 'ies'}`);
        if (deduped > 0) parts.push(`removed ${deduped} duplicate${deduped === 1 ? '' : 's'}`);
        if (disabled > 0) parts.push(`disabled ${disabled} incompatible mod${disabled === 1 ? '' : 's'}`);
        if (updated > 0) parts.push(`updated ${updated} mod${updated === 1 ? '' : 's'}`);
        const msg = parts.length ? `Fixed mods: ${parts.join(', ')}.` : 'Everything already looked good — nothing to fix.';
        showToast(msg, 'success', 'Fix Mods');
        if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, true, 'Done');
      } catch (e) {
        showToast('Failed to fix mods: ' + e, 'error');
        if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, false, 'Failed');
      } finally {
        fixRunBtn.disabled = false;
        fixRunBtn.textContent = originalLabel;
        setUpdateButtonsBusy(false);
      }
    });
  }
});

// ══════════════════════════════════════════════════════════════════
// DISCOVER (Modrinth browser)
// ══════════════════════════════════════════════════════════════════
const DISCOVER_DEFAULT_PAGE_SIZE = 30;
const DISCOVER_PAGE_SIZES = [10, 20, 30, 40, 60, 100];
const DISCOVER_PREFS_KEY = 'zerolauncher-discover-prefs';

function loadDiscoverPrefs() {
  try {
    const raw = localStorage.getItem(DISCOVER_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function saveDiscoverPrefs() {
  try {
    localStorage.setItem(DISCOVER_PREFS_KEY, JSON.stringify({
      view: discoverState.view,
      pageSize: discoverState.pageSize,
    }));
  } catch { /* storage unavailable, ignore */ }
}

const discoverPrefs = loadDiscoverPrefs();

// Incremented each time a new search is kicked off.  Every in-flight call
// captures the value at launch; if the value has changed by the time the
// response arrives, the result is from a superseded search and is dropped.
let discoverSearchGeneration = 0;

let discoverState = {
  platform: 'modrinth',       // 'modrinth' | 'curseforge'
  query: '',
  type: 'resourcepack',       // 'modpack' | 'mod' | 'resourcepack' | 'shader'
  loader: 'any',
  shaderLoader: 'any',
  gameVersion: '',        // '' = any
  categories: [],         // selected category slugs
  features: [],           // selected feature slugs (for shaders)
  performanceImpact: '',  // selected performance impact slug (for shaders)
  environment: 'any',     // 'any' | 'client' | 'server' (mods only)
  resolution: '',         // '' = any, else e.g. "16x-32x" (resourcepacks only)
  license: '',            // '' = any, else SPDX short id
  openSourceOnly: false,
  targetInstance: null, // { minecraft_version, loader } or null
  page: 1,
  pageSize: DISCOVER_PAGE_SIZES.includes(discoverPrefs.pageSize) ? discoverPrefs.pageSize : DISCOVER_DEFAULT_PAGE_SIZE,
  view: discoverPrefs.view === 'list' ? 'list' : 'grid',       // 'grid' | 'list'
  totalHits: 0,
  loaded: false,
  syncedInstanceId: null, // last selectedInstanceId the tab's filters/search were refreshed for
  platformFilters: {
    modrinth: null,
    curseforge: null,
  },
};

// Lazily-fetched Modrinth tag data (game versions / categories / licenses),
// cached so re-opening a filter dropdown doesn't refetch every time.
let discoverTagCache = {
  gameVersions: null,      // DiscoverGameVersion[]
  categoriesByType: {},    // { mod: DiscoverCategory[], resourcepack: DiscoverCategory[], shader: DiscoverCategory[] }
  resolutions: null,       // DiscoverCategory[] (resourcepacks only)
  performanceImpacts: null,// DiscoverCategory[] (shaders only)
  features: null,          // DiscoverCategory[] (shaders only)
  licenses: null,          // DiscoverLicense[]
};

function discoverEscape(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}

// ══════════════════════════════════════════════════════════════════
// PRESETS
// ══════════════════════════════════════════════════════════════════
const presetsState = {
  loaded: false,
  presets: [],
  syncedInstanceId: undefined,
  syncTotal: 0,
  syncDone: 0,
  syncing: false,
};

let presetsInstanceSelectWired = false;

function initPresetsTabIfNeeded() {
  presetsState.syncedInstanceId = selectedInstanceId;
  populatePresetsInstanceSelect();
  if (!presetsInstanceSelectWired) {
    presetsInstanceSelectWired = true;
    const sel = document.getElementById('presets-instance-select');
    // Re-render whenever the target instance changes, so every preset
    // card's Apply button (and each card's own "target" state) reflects
    // whichever instance is currently selected here, instead of only
    // ever picking up the value that happened to be selected the one
    // time the presets grid was originally built.
    if (sel) sel.addEventListener('change', () => renderPresets());
  }

  // Wire progress-bar events once
  if (!presetsState.listening) {
    presetsState.listening = true;

    // Sync started: show banner in indeterminate mode until first preset arrives
    api.onPresetSyncStart((event) => {
      const total = event.payload?.total || 0;
      presetsState.syncTotal = total;
      presetsState.syncDone = 0;
      presetsState.syncing = true;
      const banner = document.getElementById('preset-sync-banner');
      const bar = document.getElementById('preset-sync-bar');
      const label = document.getElementById('preset-sync-label');
      const countEl = document.getElementById('preset-sync-count');
      if (!banner) return;
      banner.classList.remove('hidden', 'is-done');
      bar.classList.toggle('is-indeterminate', total === 0);
      bar.style.width = '0%';
      label.textContent = 'Syncing presets from GitHub…';
      countEl.textContent = total > 0 ? `0 / ${total}` : '';
    });

    // Coalesces the burst of sync events into one read + one render.
    let presetsRefreshTimer = null;
    const schedulePresetsRefresh = () => {
      if (presetsRefreshTimer) clearTimeout(presetsRefreshTimer);
      presetsRefreshTimer = setTimeout(async () => {
        presetsRefreshTimer = null;
        try {
          const presets = await api.getLocalPresets();
          presetsState.presets = presets || [];
          const tab = document.getElementById('tab-presets');
          if (tab && tab.classList.contains('active')) renderPresets();
        } catch (_) {}
      }, 200);
    };

    // One preset finished: advance bar
    api.onPresetSynced(async (event) => {
      const { done = 0, total = 0 } = event.payload || {};
      presetsState.syncDone = done;
      presetsState.syncTotal = total;
      const bar = document.getElementById('preset-sync-bar');
      const countEl = document.getElementById('preset-sync-count');
      if (bar && total > 0) {
        bar.classList.remove('is-indeterminate');
        bar.style.width = `${Math.round((done / total) * 100)}%`;
      }
      if (countEl && total > 0) countEl.textContent = `${done} / ${total}`;

      // Use getLocalPresets (NOT listPresets) — listPresets spawns a new background
      // sync which would create an infinite event loop and hide new presets.
      schedulePresetsRefresh();
    });

    // All presets done: complete bar, do a final read of all local presets
    // to catch any that were added, then fade the banner out.
    api.onPresetSyncDone(async (event) => {
      const { done = 0, total = 0 } = event.payload || {};
      presetsState.syncing = false;
      const banner = document.getElementById('preset-sync-banner');
      const bar = document.getElementById('preset-sync-bar');
      const label = document.getElementById('preset-sync-label');
      const countEl = document.getElementById('preset-sync-count');
      if (bar && total > 0) {
        bar.classList.remove('is-indeterminate');
        bar.style.width = '100%';
      }
      if (label) label.textContent = 'Presets up to date!';
      if (countEl && total > 0) countEl.textContent = `${done} / ${total}`;

      // Final authoritative read — picks up every preset now on disk,
      // including newly added ones that only appeared during this sync.
      // Icons may have changed during the sync, so drop the cached ones.
      presetIconCache.clear();
      schedulePresetsRefresh();

      // Fade banner out after a short delay
      setTimeout(() => {
        if (banner) banner.classList.add('is-done');
      }, 1400);
    });
  }

  let presetsFirstLoad = null;
  if (!presetsState.loaded) {
    presetsState.loaded = true;
    presetsFirstLoad = loadPresets();
  } else if (presetsState.syncedInstanceId !== selectedInstanceId) {
    // Already loaded from an earlier visit, but the selected instance may
    // have changed while Presets wasn't the active tab (that live sync
    // only runs for the active tab; see `syncInstanceSelectionAcrossTabs`)
    // — this catches re-entering the tab after switching elsewhere.
    renderPresets();
  }

  // Every time the Presets window/tab is opened: show whatever is on disk
  // instantly (above), then silently diff against GitHub in the background
  // and pull down anything missing. onPresetSynced/onPresetSyncDone above
  // merge new presets into presetsState + re-render as they land, so this
  // is fire-and-forget — no loading blocker, no need to wait on it here.
  triggerBackgroundPresetSync();
  // Returned so the startup pre-warm can wait for the first render.
  return presetsFirstLoad;
}

// Kicks off a GitHub preset sync in the background, guarded so we never
// have two overlapping syncs running (e.g. rapidly switching tabs).
async function triggerBackgroundPresetSync() {
  if (presetsState.syncing) return;
  presetsState.syncing = true;
  try {
    await api.syncPresets();
  } catch (_) {
    // Offline / GitHub unreachable — silently keep whatever is local.
  } finally {
    presetsState.syncing = false;
  }
}

function populatePresetsInstanceSelect() {
  const sel = document.getElementById('presets-instance-select');
  if (!sel) return;
  const instances = getInstances();
  sel.innerHTML = '<option value="">Select a target instance…</option>';
  instances.forEach(inst => {
    const opt = document.createElement('option');
    opt.value = inst.version_id;
    opt.textContent = inst.name || inst.version_id;
    // Always follow the globally selected instance, same as Mods/Discover
    // — Presets targets whatever instance is currently selected rather
    // than remembering its own separate choice across visits.
    if (inst.version_id === selectedInstanceId) opt.selected = true;
    sel.appendChild(opt);
  });
}

async function loadPresets() {
  const grid = document.getElementById('presets-grid');
  if (!grid) return;
  try {
    const presets = await api.listPresets();
    presetsState.presets = presets || [];
    renderPresets();
  } catch (e) {
    grid.innerHTML = `<div class="empty-state"><span>Failed to load presets: ${discoverEscape(String(e))}</span></div>`;
  }
}

function currentPresetsTargetInstance() {
  const sel = document.getElementById('presets-instance-select');
  const id = (sel && sel.value) ? sel.value : selectedInstanceId;
  if (!id) return null;
  return getInstances().find(i => i.version_id === id) || null;
}

function presetLoadersCompatible(presetLoader, targetLoader) {
  if (!presetLoader || !targetLoader) return false;
  const p = presetLoader.toUpperCase();
  const t = targetLoader.toUpperCase();
  if (p === t) return true;
  return p === 'FABRIC' && t === 'QUILT';
}

function renderPresets() {
  const grid = document.getElementById('presets-grid');
  if (!grid) return;
  const presets = presetsState.presets;
  if (!presets.length) {
    grid.innerHTML = '<div class="empty-state"><span>No presets found in Zero Launcher/presets</span></div>';
    return;
  }
  grid.innerHTML = '';

  // Split presets into sections by their presetType (e.g. "Performance",
  // "Quality Of Life") instead of one flat grid, so related presets are
  // grouped together. Untyped presets fall into a shared "Other" section.
  const groups = new Map();
  presets.forEach(preset => {
    const key = (preset.type && preset.type.trim()) ? preset.type.trim() : 'Other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(preset);
  });

  const orderedKeys = Array.from(groups.keys()).sort((a, b) => {
    if (a === 'Other') return 1;
    if (b === 'Other') return -1;
    return a.localeCompare(b);
  });

  orderedKeys.forEach(key => {
    const section = document.createElement('div');
    section.className = 'preset-type-section';

    const header = document.createElement('div');
    header.className = 'preset-type-header';
    const groupPresets = groups.get(key);
    header.innerHTML = `<span class="preset-type-name">${discoverEscape(key)}</span><span class="preset-type-count">${groupPresets.length}</span>`;
    section.appendChild(header);

    const sectionGrid = document.createElement('div');
    sectionGrid.className = 'presets-grid';
    groupPresets.forEach(preset => sectionGrid.appendChild(buildPresetCard(preset)));
    section.appendChild(sectionGrid);

    grid.appendChild(section);
  });
}

function buildPresetCard(preset) {
    const card = document.createElement('div');
    card.className = 'preset-card';

    const top = document.createElement('div');
    top.className = 'preset-card-top';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'preset-card-icon';
    top.appendChild(iconWrap);
    loadPresetIconInto(iconWrap, preset.id);

    const titleCol = document.createElement('div');
    titleCol.style.flex = '1';
    titleCol.style.minWidth = '0';
    const title = document.createElement('div');
    title.className = 'preset-card-title';
    title.textContent = preset.name;
    titleCol.appendChild(title);

    // Compact single-line meta row (pills first, then the description as
    // trailing muted text) — matches the instance list's name+meta layout
    // instead of a multi-line card body.
    const pillRow = document.createElement('div');
    pillRow.className = 'preset-pill-row';
    (preset.mod_loaders || []).forEach(l => {
      const p = document.createElement('span');
      p.className = 'preset-pill';
      p.textContent = l;
      pillRow.appendChild(p);
    });
    const modCountPill = document.createElement('span');
    modCountPill.className = 'preset-pill';
    const modCount = (preset.mods || []).length;
    modCountPill.textContent = `${modCount} mod${modCount !== 1 ? 's' : ''}`;
    pillRow.appendChild(modCountPill);
    if (preset.has_config) {
      const p = document.createElement('span');
      p.className = 'preset-pill config';
      p.textContent = 'Includes config';
      pillRow.appendChild(p);
    }
    titleCol.appendChild(pillRow);

    if (preset.description) {
      const desc = document.createElement('div');
      desc.className = 'preset-card-desc';
      desc.textContent = preset.description;
      desc.title = preset.description;
      titleCol.appendChild(desc);
    }

    top.appendChild(titleCol);
    card.appendChild(top);

    const actions = document.createElement('div');
    actions.className = 'preset-card-actions';

    // Reflects whichever instance is currently picked in the presets tab's
    // instance selector — re-rendered on every "change" of that selector
    // (see initPresetsTabIfNeeded), so this always names the actual target,
    // never a stale one left over from whenever the card was first built.
    const target = currentPresetsTargetInstance();
    const targetLabel = document.createElement('span');
    targetLabel.className = 'preset-card-target';
    targetLabel.textContent = target ? `→ ${target.name || target.version_id}` : 'No instance selected';
    targetLabel.title = targetLabel.textContent;
    actions.appendChild(targetLabel);

    const applyBtn = document.createElement('button');
    applyBtn.className = 'btn-accent';
    applyBtn.textContent = 'Apply';
    applyBtn.disabled = !target;
    applyBtn.addEventListener('click', () => {
      const currentTarget = currentPresetsTargetInstance();
      if (!currentTarget) {
        showToast('Select a target instance first', 'warning', 'No instance selected');
        return;
      }
      openApplyPresetOverlay(preset, currentTarget);
    });
    actions.appendChild(applyBtn);
    card.appendChild(actions);

    return card;
}

const presetIconCache = new Map(); // presetId -> Promise<dataUrl>

function getPresetIconCached(presetId) {
  if (!presetIconCache.has(presetId)) {
    const p = api.getPresetIconPath(presetId);
    presetIconCache.set(presetId, p);
    p.catch(() => presetIconCache.delete(presetId));
  }
  return presetIconCache.get(presetId);
}

async function loadPresetIconInto(container, presetId) {
  try {
    // Backend now returns a base64 data URL (data:image/png;base64,…) directly
    // so no convertFileSrc is needed — raw asset:// paths broke on preset
    // folder names that contain '&' or spaces. Cached so re-rendering the
    // grid doesn't re-read and re-send every icon over IPC each time.
    const dataUrl = await getPresetIconCached(presetId);
    if (!dataUrl) return;
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = dataUrl;
    container.innerHTML = '';
    container.appendChild(img);
  } catch (e) {
    // No icon for this preset — leave the placeholder background.
  }
}

// Resolves the file to download for one preset mod. Uses the dedicated
// backend resolver first; if that finds nothing (or errors), falls back to
// the exact lookup the Discover tab uses, so one flaky path can't leave the
// whole preset sitting there not downloading anything.
async function resolvePresetModDownload(modrinthId, loader, mcVersion) {
  let firstErr = null;
  try {
    const info = await api.resolvePresetModUrl(modrinthId, loader, mcVersion);
    if (info && info.url) return info;
  } catch (e) {
    firstErr = e;
    console.warn('[preset] resolve_preset_mod_url failed, trying fallback', modrinthId, e);
  }
  try {
    const versions = await api.discoverGetVersions(modrinthId, loader ? String(loader).toLowerCase() : null, mcVersion || null);
    if (versions && versions.length) {
      const f = (versions[0].files || []).find(x => x.primary) || (versions[0].files || [])[0];
      if (f && f.url) return { url: f.url, file_name: f.filename };
    }
  } catch (e) {
    console.warn('[preset] fallback version lookup failed', modrinthId, e);
    if (firstErr) throw e;
  }
  if (firstErr) throw firstErr;
  return null;
}

// ── Apply Preset overlay ──
let applyPresetState = null; // { preset, targetInstance, checkboxRows: [{name, modrinthId, checkbox, statusEl}] }
// True only while mods/config are actually being applied — same purpose as
// modpackImportTaskRunning above.
let applyPresetTaskRunning = false;
let applyPresetCurrentDlId = null;

function setPresetModStatus(row, status, label) {
  row.statusEl.className = 'apply-preset-mod-status ' + status;
  row.statusEl.textContent = label;
}

function openApplyPresetOverlay(preset, targetInstance) {
  applyPresetState = { preset, targetInstance, rows: [] };

  document.getElementById('apply-preset-title').textContent = `Apply Preset — ${preset.name}`;

  const targetLoader = (targetInstance.loader || 'vanilla').toUpperCase();
  const presetLoaders = preset.mod_loaders || [];
  const loaderMatches = presetLoaders.length === 0
    || presetLoaders.some(l => presetLoadersCompatible(l, targetLoader));

  const info = document.getElementById('apply-preset-info');
  info.innerHTML = `→ Target: <strong>${discoverEscape(targetInstance.name || targetInstance.version_id)}</strong> (MC ${discoverEscape(targetInstance.minecraft_version || '?')}, ${discoverEscape(targetLoader)})` +
    (!loaderMatches ? `<span class="warn">This preset targets ${discoverEscape(presetLoaders.join('/'))} — mods below are unchecked by default since they won't work on ${discoverEscape(targetLoader)}.</span>` : '');

  const list = document.getElementById('apply-preset-mod-list');
  list.innerHTML = '';
  (preset.mods || []).forEach(mod => {
    const row = document.createElement('div');
    row.className = 'apply-preset-mod-row';

    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const hasId = !!mod.modrinth_id;
    cb.checked = hasId && loaderMatches;
    cb.disabled = !hasId;
    label.appendChild(cb);
    const nameSpan = document.createElement('span');
    nameSpan.textContent = mod.name;
    label.appendChild(nameSpan);
    row.appendChild(label);

    const statusEl = document.createElement('span');
    statusEl.className = 'apply-preset-mod-status';
    row.appendChild(statusEl);

    const rowObj = { name: mod.name, modrinthId: mod.modrinth_id, checkbox: cb, statusEl };
    if (!hasId) {
      setPresetModStatus(rowObj, 'skipped', 'Skipped — no Modrinth ID');
    } else {
      setPresetModStatus(rowObj, 'waiting', 'Waiting');
    }
    applyPresetState.rows.push(rowObj);
    list.appendChild(row);
  });

  const configRow = document.getElementById('apply-preset-config-row');
  const useConfigCb = document.getElementById('apply-preset-use-config');
  configRow.classList.toggle('hidden', !preset.has_config);
  useConfigCb.checked = true;

  document.getElementById('apply-preset-progress').classList.add('hidden');
  const confirmBtn = document.getElementById('btn-apply-preset-confirm');
  confirmBtn.disabled = false;
  confirmBtn.textContent = 'Apply Preset';

  document.getElementById('apply-preset-overlay').classList.remove('hidden');

  // Mark mods already present in the target instance's mods folder so
  // they're unchecked and skipped instead of being redownloaded.
  api.getPresetInstalledMods(preset.id, targetInstance.directory).then(names => {
    if (!applyPresetState || applyPresetState.preset !== preset) return; // overlay moved on
    const already = new Set(names || []);
    applyPresetState.rows.forEach(r => {
      if (!already.has(r.name)) return;
      r.checkbox.checked = false;
      r.checkbox.disabled = true;
      setPresetModStatus(r, 'already_installed', 'Already installed');
    });
  }).catch(() => {});
}

function closeApplyPresetOverlay() {
  document.getElementById('apply-preset-overlay').classList.add('hidden');
  if (applyPresetTaskRunning) {
    if (window.hwMinimize) window.hwMinimize('apply-preset-overlay', 'Apply Preset');
  } else {
    if (window.hwDone) window.hwDone('apply-preset-overlay');
  }
  applyPresetState = null;
}

function initApplyPresetOverlayEvents() {
  document.getElementById('btn-close-apply-preset').addEventListener('click', closeApplyPresetOverlay);
  const cancelBtn = document.getElementById('btn-cancel-apply-preset');
  if (cancelBtn) cancelBtn.addEventListener('click', async () => {
    // While a preset is being applied, Cancel must actually stop it —
    // not just hide the window and leave downloads running behind it.
    if (applyPresetTaskRunning && applyPresetCurrentDlId) {
      cancelBtn.disabled = true;
      const lbl = document.getElementById('apply-preset-progress-label');
      if (lbl) lbl.textContent = 'Cancelling…';
      if (dlWidgetGeneric && dlWidgetGeneric.cancel) await dlWidgetGeneric.cancel(applyPresetCurrentDlId);
      else await api.cancelGenericDownload(applyPresetCurrentDlId).catch(() => {});
      cancelBtn.disabled = false;
      return;
    }
    closeApplyPresetOverlay();
  });
  document.getElementById('btn-preset-select-all').addEventListener('click', () => {
    if (!applyPresetState) return;
    applyPresetState.rows.forEach(r => { if (!r.checkbox.disabled) r.checkbox.checked = true; });
  });
  document.getElementById('btn-preset-select-none').addEventListener('click', () => {
    if (!applyPresetState) return;
    applyPresetState.rows.forEach(r => { r.checkbox.checked = false; });
  });
  document.getElementById('btn-apply-preset-confirm').addEventListener('click', async () => {
    if (!applyPresetState) return;
    const { preset, targetInstance, rows } = applyPresetState;
    const selected = rows.filter(r => r.checkbox.checked && !r.checkbox.disabled);
    const useConfigCb = document.getElementById('apply-preset-use-config');
    const useConfig = !document.getElementById('apply-preset-config-row').classList.contains('hidden') && useConfigCb.checked;

    if (!selected.length && !useConfig) {
      showToast('Select at least one mod or enable the config toggle', 'warning', 'Nothing to apply');
      return;
    }

    const confirmBtn = document.getElementById('btn-apply-preset-confirm');
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Applying…';
    applyPresetTaskRunning = true;
    const progress = document.getElementById('apply-preset-progress');
    const progressLabel = document.getElementById('apply-preset-progress-label');
    progress.classList.remove('hidden');

    // Each preset gets its own card in the shared downloads widget, so the
    // transfer shows real per-mod progress and — since each mod is streamed
    // down via the same chunk-checked discoverDownload() used elsewhere —
    // hitting Cancel there stops it within a fraction of a second instead of
    // waiting for a whole (previously un-cancellable) backend call to finish.
    const dlId = `preset-${preset.id}-${Date.now()}`;
    const directory = targetInstance.directory;
    const loader = (targetInstance.loader && targetInstance.loader !== 'vanilla') ? targetInstance.loader : null;
    const mcVersion = targetInstance.minecraft_version;

    try {
    if (dlWidgetGeneric) {
      // No custom onCancel — the default already does exactly what's
      // needed: flag the card as cancelled (so isCancelled(dlId) below sees
      // it immediately) and call cancelGenericDownload(dlId), the same id
      // each mod's discoverDownload() call is checking.
      dlWidgetGeneric.begin(dlId, `Applying ${preset.name}`, `0 / ${selected.length} mods`, { determinate: true, icon: 'preset' });
      dlWidgetGeneric.seedFiles(dlId, selected.map(r => r.name));
      // Swap the flat preset glyph for the preset's own icon once it
      // resolves, if it has one — same lookup the preset cards themselves
      // use, so this stays visually consistent with the rest of the app.
      api.getPresetIconPath(preset.id).then((dataUrl) => {
        if (!dataUrl) return;
        dlWidgetGeneric.setIcon(dlId, dataUrl, 'preset');
      }).catch(() => {});
    }
    } catch (e) {
      // The downloads card is cosmetic — never let it stop the apply itself.
      console.error('[preset] could not set up the downloads card', e);
    }
    const cancelled = () => dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId);
    console.info('[preset] applying', preset.id, 'to', directory, { loader, mcVersion, mods: selected.length, config: useConfig });

    selected.forEach(r => setPresetModStatus(r, 'waiting', 'Queued'));

    let installedCount = 0;
    let failedCount = 0;
    let wasCancelled = false;
    let settledCount = 0;
    let configCopied = false;
    let configError = null;
    let fatalError = null;
    applyPresetCurrentDlId = dlId;

    try {
      // Multiple mods download at once (Settings → Performance & Java →
      // Concurrent Downloads, default 3), each with its own row/status.
      await runWithConcurrency(selected, getDownloadConcurrency(), async (r) => {
        if (cancelled()) { wasCancelled = true; setPresetModStatus(r, 'skipped', 'Cancelled'); settledCount++; return; }

        setPresetModStatus(r, 'downloading', 'Downloading…');

        try {
          const info = await resolvePresetModDownload(r.modrinthId, loader, mcVersion);
          if (cancelled()) { wasCancelled = true; setPresetModStatus(r, 'skipped', 'Cancelled'); return; }
          if (!info) {
            failedCount++;
            setPresetModStatus(r, 'failed', 'No compatible version found');
            return;
          }
          await trackedDiscoverDownload(directory, 'mod', info.url, info.file_name, dlId, r.name);
          installedCount++;
          setPresetModStatus(r, 'installed', 'Downloaded');
        } catch (e) {
          if (cancelled() || String(e).toLowerCase().includes('cancel')) {
            wasCancelled = true;
            setPresetModStatus(r, 'skipped', 'Cancelled');
          } else {
            failedCount++;
            setPresetModStatus(r, 'failed', String(e));
          }
        } finally {
          settledCount++;
          progressLabel.textContent = `Applying preset… (${Math.min(settledCount, selected.length)} / ${selected.length})`;
          if (dlWidgetGeneric) {
            dlWidgetGeneric.update(dlId, null, `${Math.min(settledCount, selected.length)} / ${selected.length} mods`, (Math.min(settledCount, selected.length) / selected.length) * 100);
          }
        }
      });

      if (cancelled()) wasCancelled = true;

      if (useConfig && !wasCancelled) {
        try {
          configCopied = await api.applyPresetConfig(preset.id, directory);
        } catch (e) {
          configError = String(e);
        }
      }
    } catch (e) {
      console.error('Apply preset failed', e);
      fatalError = String(e);
    } finally {
      applyPresetCurrentDlId = null;
      if (dlWidgetGeneric) {
        dlWidgetGeneric.update(dlId, null, `${installedCount} / ${selected.length} mods`, 100);
        dlWidgetGeneric.end(dlId, !wasCancelled && !fatalError && failedCount === 0, wasCancelled ? 'Cancelled' : undefined);
      }
    }

    if (fatalError) {
      showToast(`Failed to apply preset: ${fatalError}`, 'error', 'Preset failed');
    } else if (wasCancelled) {
      showToast(installedCount > 0
        ? `Preset application cancelled (${installedCount} mod${installedCount === 1 ? '' : 's'} had already been installed)`
        : 'Preset application cancelled', 'info', 'Cancelled');
    } else {
      let msg = selected.length ? `Installed ${installedCount} of ${selected.length} mod(s).` : '';
      if (configCopied) msg += (msg ? '\n' : '') + 'Copied the recommended mods config.';
      if (configError) msg += (msg ? '\n' : '') + `Failed to copy config: ${configError}`;

      if (failedCount === 0 && !configError) {
        showToast(msg || 'Preset applied', 'success', 'Preset applied');
      } else {
        showToast(msg || 'Preset applied with issues', 'warning', 'Preset applied with issues');
      }
    }

    loadModInstances().then(() => loadMods({ keepCards: true })).catch(() => {});
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Apply Preset';
    applyPresetTaskRunning = false;
    if (window.hwDone) window.hwDone('apply-preset-overlay');
    setTimeout(closeApplyPresetOverlay, wasCancelled ? 300 : (failedCount || fatalError ? 2500 : 900));
  });
}

// ── Export Mods (rebuilt) ──
let _exportModsCtx = null;

function _emUpdateCount() {
  const countEl = document.getElementById("export-mods-count");
  const confirmBtn = document.getElementById("btn-export-mods-confirm");
  if (!countEl || !_exportModsCtx) return;
  const checked = _exportModsCtx.rows.filter(r => r.checkbox.checked).length;
  countEl.textContent = `${checked} of ${_exportModsCtx.rows.length} selected`;
  if (confirmBtn) confirmBtn.disabled = checked === 0;
}

function closeExportModsOverlay() {
  const overlay = document.getElementById("export-mods-overlay");
  if (overlay) overlay.classList.add("hidden");
  _exportModsCtx = null;
}

function openExportModsOverlay() {
  const inst = getModsTargetInstance();
  if (!inst) {
    showToast("Select an instance first", "warning", "No instance");
    return;
  }

  const directory = getModsTargetDirectory();
  const exportBtn = document.getElementById("btn-export-mods");
  if (exportBtn) exportBtn.classList.add("is-loading");

  gatherModsForDirectory(directory).then(async (mods) => {
    if (exportBtn) exportBtn.classList.remove("is-loading");
    if (!mods || mods.length === 0) {
      showToast("This instance has no mods to export.", "info", "No mods");
      return;
    }

    const withHash = mods.filter(m => m.sha1);
    let lookup = {};
    if (withHash.length && api.identifyModsByHash) {
      try {
        lookup = await api.identifyModsByHash(withHash.map(m => m.sha1));
      } catch (e) {
        console.warn("Hash identification failed:", e);
      }
    }

    const overlay = document.getElementById("export-mods-overlay");
    const summaryEl = document.getElementById("export-mods-summary");
    const listEl = document.getElementById("export-mods-list");
    const searchEl = document.getElementById("export-mods-search");
    if (!overlay || !listEl) return;

    const loaderStr = (inst.loader && inst.loader !== "vanilla") ? inst.loader.toUpperCase() : "VANILLA";
    const metaStr = [inst.minecraft_version, loaderStr, `${mods.length} mods`].filter(Boolean).join(" · ");

    if (summaryEl) {
      summaryEl.innerHTML = `
        <div class="im-summary-side">
          <span class="im-summary-label">Instance</span>
          <span class="im-summary-value">${_imEscape(inst.name || inst.version_id)}</span>
          <span class="im-summary-meta">${_imEscape(metaStr)}</span>
        </div>
        <div class="im-summary-arrow" aria-hidden="true">→</div>
        <div class="im-summary-side">
          <span class="im-summary-label">Output</span>
          <span class="im-summary-value">JSON Mod List</span>
          <span class="im-summary-meta">Portable export</span>
        </div>
      `;
    }

    if (searchEl) searchEl.value = "";
    listEl.innerHTML = "";
    const rows = [];

    for (const mod of mods) {
      const fileName = mod.file_name || mod.name || "mod.jar";
      const displayName = mod.name || fileName.replace(/\.jar(\.disabled)?$/i, "");
      const idInfo = mod.sha1 ? lookup[mod.sha1] : null;
      const modrinthId = (idInfo && (idInfo.project_id || idInfo.id)) || "";

      const rowEl = document.createElement("div");
      rowEl.className = "im-row";

      const label = document.createElement("label");
      label.className = "im-row-label";

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;

      const textWrap = document.createElement("span");
      textWrap.className = "im-row-text";

      const nameEl = document.createElement("span");
      nameEl.className = "im-row-name";
      nameEl.textContent = displayName;
      textWrap.appendChild(nameEl);

      if (fileName !== displayName) {
        const fileEl = document.createElement("span");
        fileEl.className = "im-row-file";
        fileEl.textContent = fileName;
        textWrap.appendChild(fileEl);
      }

      label.appendChild(checkbox);
      label.appendChild(textWrap);

      const badgeEl = document.createElement("span");
      badgeEl.className = "im-badge" + (modrinthId ? " is-ok" : " is-warn");
      badgeEl.textContent = modrinthId ? "Modrinth" : "Local";

      rowEl.appendChild(label);
      rowEl.appendChild(badgeEl);
      listEl.appendChild(rowEl);

      checkbox.addEventListener("change", _emUpdateCount);
      rows.push({ name: displayName, fileName, modrinthId, rowEl, checkbox });
    }

    _exportModsCtx = { instance: inst, rows };
    _emUpdateCount();
    overlay.classList.remove("hidden");
  }).catch(e => {
    if (exportBtn) exportBtn.classList.remove("is-loading");
    showToast("Failed to read mods: " + e, "error");
  });
}

function initExportModsOverlayEvents() {
  const closeBtn = document.getElementById("btn-close-export-mods");
  const cancelBtn = document.getElementById("btn-cancel-export-mods");
  const allBtn = document.getElementById("btn-export-mods-all");
  const noneBtn = document.getElementById("btn-export-mods-none");
  const searchEl = document.getElementById("export-mods-search");
  const confirmBtn = document.getElementById("btn-export-mods-confirm");

  if (closeBtn) closeBtn.addEventListener("click", closeExportModsOverlay);
  if (cancelBtn) cancelBtn.addEventListener("click", closeExportModsOverlay);

  if (allBtn) {
    allBtn.addEventListener("click", () => {
      if (!_exportModsCtx) return;
      for (const r of _exportModsCtx.rows) {
        if (!r.rowEl.classList.contains("hidden")) r.checkbox.checked = true;
      }
      _emUpdateCount();
    });
  }

  if (noneBtn) {
    noneBtn.addEventListener("click", () => {
      if (!_exportModsCtx) return;
      for (const r of _exportModsCtx.rows) {
        if (!r.rowEl.classList.contains("hidden")) r.checkbox.checked = false;
      }
      _emUpdateCount();
    });
  }

  if (searchEl) {
    searchEl.addEventListener("input", () => {
      if (!_exportModsCtx) return;
      const q = searchEl.value.trim().toLowerCase();
      for (const r of _exportModsCtx.rows) {
        const match = !q || r.name.toLowerCase().includes(q) || r.fileName.toLowerCase().includes(q);
        r.rowEl.classList.toggle("hidden", !match);
      }
    });
  }

  if (confirmBtn) {
    confirmBtn.addEventListener("click", async () => {
      if (!_exportModsCtx) return;
      const { instance, rows } = _exportModsCtx;
      const selected = rows.filter(r => r.checkbox.checked);
      if (selected.length === 0) return;

      const safeName = (instance.name || instance.version_id || "instance").replace(/[\\/:*?"<>|]/g, "_");
      let savePath;
      try {
        savePath = await window.__TAURI__.dialog.save({
          title: "Save Mod List As",
          defaultPath: `${safeName}_mods.json`,
          filters: [{ name: "JSON Files", extensions: ["json"] }],
        });
      } catch (e) {
        showToast("Failed to open save dialog: " + e, "error");
        return;
      }
      if (!savePath) return;
      if (!savePath.toLowerCase().endsWith(".json")) savePath += ".json";

      const loaderStr = (instance.loader && instance.loader !== "vanilla") ? instance.loader.toUpperCase() : "VANILLA";
      const root = {
        launcherVersion: "Zero Launcher",
        instanceName: instance.name || instance.version_id,
        mcVersion: instance.minecraft_version,
        modLoader: loaderStr,
      };
      if (instance.loader_version && instance.loader_version !== "latest") {
        root.modLoaderVersion = instance.loader_version;
      }
      root.mods = selected.map(r => {
        const m = { name: r.name, fileName: r.fileName };
        if (r.modrinthId) {
          m.modrinthId = r.modrinthId;
          m.modrinthUrl = `https://modrinth.com/mod/${r.modrinthId}`;
        }
        return m;
      });

      try {
        await api.exportModsList(savePath, JSON.stringify(root, null, 2));
        showToast(`Exported ${selected.length} mod(s) to ${savePath.split(/[/\\]/).pop()}`, "success", "Mods exported");
        closeExportModsOverlay();
      } catch (e) {
        showToast("Failed to export mods list: " + e, "error");
      }
    });
  }
}


// ── Import Mods (rebuilt) ──
let _importModsCtx = null;

function _imEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _imTargetDir(inst) {
  if (typeof getModsTargetDirectory === 'function') {
    const d = getModsTargetDirectory();
    if (d) return d;
  }
  if (inst && inst.game_dir) {
    const sep = inst.game_dir.includes('\\') ? '\\' : '/';
    return inst.game_dir.replace(/[\\/]+$/, '') + sep + 'mods';
  }
  return '';
}

function _imSetBadge(row, kind, text) {
  if (!row || !row.badgeEl) return;
  row.badgeEl.className = 'im-badge' + (kind ? ` is-${kind}` : '');
  row.badgeEl.textContent = text;
}

function _imUpdateCount() {
  const countEl = document.getElementById('import-mods-count');
  const confirmBtn = document.getElementById('btn-import-mods-confirm');
  if (!countEl || !_importModsCtx) return;
  const checked = _importModsCtx.rows.filter(r => r.checkbox.checked && !r.checkbox.disabled).length;
  countEl.textContent = `${checked} selected`;
  if (confirmBtn && !_importModsCtx.busy) {
    confirmBtn.disabled = checked === 0;
  }
}

function _imExtractModrinthId(entry) {
  if (entry.modrinthId && typeof entry.modrinthId === 'string') return entry.modrinthId.trim();
  if (entry.modrinthUrl && typeof entry.modrinthUrl === 'string') {
    const m = entry.modrinthUrl.match(/modrinth\.com\/(?:mod|project)\/([^/?#]+)/i);
    if (m) return m[1];
  }
  return '';
}

async function startImportMods() {
  const target = getModsTargetInstance();
  if (!target) {
    showToast('Select an instance first before importing mods.', 'warning', 'No instance');
    return;
  }

  let filePath;
  try {
    filePath = await window.__TAURI__.dialog.open({
      title: 'Select Mod List JSON',
      multiple: false,
      filters: [{ name: 'JSON Files', extensions: ['json'] }],
    });
  } catch (e) {
    showToast('Could not open file picker: ' + e, 'error');
    return;
  }
  if (!filePath || typeof filePath !== 'string') return;

  let raw;
  try {
    raw = await api.readModsListFile(filePath);
  } catch (e) {
    showToast('Could not read file: ' + e, 'error');
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    showToast('The selected file is not valid JSON.', 'error', 'Invalid file');
    return;
  }

  if (!parsed || !Array.isArray(parsed.mods) || parsed.mods.length === 0) {
    showToast('No mods found in the selected JSON file.', 'warning', 'Empty list');
    return;
  }

  openImportModsOverlay(target, parsed, filePath.split(/[/\\]/).pop());
}

function openImportModsOverlay(targetInstance, data, fileName) {
  const overlay = document.getElementById('import-mods-overlay');
  const summaryEl = document.getElementById('import-mods-summary');
  const listEl = document.getElementById('import-mods-list');
  const searchEl = document.getElementById('import-mods-search');
  const progressEl = document.getElementById('import-mods-progress');
  const progressBar = document.getElementById('import-mods-progress-bar');
  const progressPct = document.getElementById('import-mods-progress-pct');
  const confirmBtn = document.getElementById('btn-import-mods-confirm');
  if (!overlay || !listEl) return;

  const srcName = data.instanceName || fileName || 'Export file';
  const srcMeta = [data.mcVersion, data.modLoader].filter(Boolean).join(' · ') || 'Unknown';
  const dstName = targetInstance.name || targetInstance.version_id;
  const dstMeta = [targetInstance.minecraft_version, (targetInstance.loader || 'vanilla').toUpperCase()].join(' · ');

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div class="im-summary-side">
        <span class="im-summary-label">Source</span>
        <span class="im-summary-value">${_imEscape(srcName)}</span>
        <span class="im-summary-meta">${_imEscape(srcMeta)}</span>
      </div>
      <div class="im-summary-arrow" aria-hidden="true">→</div>
      <div class="im-summary-side">
        <span class="im-summary-label">Target</span>
        <span class="im-summary-value">${_imEscape(dstName)}</span>
        <span class="im-summary-meta">${_imEscape(dstMeta)}</span>
      </div>
    `;
  }

  if (searchEl) searchEl.value = '';
  if (progressEl) progressEl.classList.add('hidden');
  if (progressBar) progressBar.style.width = '0%';
  if (progressPct) progressPct.textContent = '0%';
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Import Selected';
  }

  listEl.innerHTML = '';
  const rows = [];

  for (const entry of data.mods) {
    const name = String(entry.name || entry.fileName || 'Unknown mod').trim();
    const modFile = String(entry.fileName || '').trim();
    const modrinthId = _imExtractModrinthId(entry);
    const canImport = Boolean(modrinthId || modFile || name);

    const rowEl = document.createElement('div');
    rowEl.className = 'im-row' + (canImport ? '' : ' is-disabled');

    const label = document.createElement('label');
    label.className = 'im-row-label';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = canImport;
    checkbox.disabled = !canImport;

    const textWrap = document.createElement('span');
    textWrap.className = 'im-row-text';

    const nameEl = document.createElement('span');
    nameEl.className = 'im-row-name';
    nameEl.textContent = name;
    textWrap.appendChild(nameEl);

    if (modFile && modFile !== name) {
      const fileEl = document.createElement('span');
      fileEl.className = 'im-row-file';
      fileEl.textContent = modFile;
      textWrap.appendChild(fileEl);
    }

    label.appendChild(checkbox);
    label.appendChild(textWrap);

    const badgeEl = document.createElement('span');
    badgeEl.className = 'im-badge';

    rowEl.appendChild(label);
    rowEl.appendChild(badgeEl);
    listEl.appendChild(rowEl);

    const rowObj = { name, fileName: modFile, modrinthId, rowEl, checkbox, badgeEl };
    checkbox.addEventListener('change', _imUpdateCount);
    _imSetBadge(rowObj, canImport ? '' : 'warn', canImport ? (modrinthId ? 'Ready' : 'Search') : 'No info');
    rows.push(rowObj);
  }

  _importModsCtx = { targetInstance, rows, busy: false };
  _imUpdateCount();
  overlay.classList.remove('hidden');

  const dir = _imTargetDir(targetInstance);
  if (dir && typeof gatherModsForDirectory === 'function') {
    gatherModsForDirectory(dir).then(existing => {
      if (!_importModsCtx || _importModsCtx.targetInstance !== targetInstance) return;
      const existingNames = new Set((existing || []).map(m => String(m.name || m.file_name || '').toLowerCase()));
      const existingFiles = new Set((existing || []).map(m => String(m.file_name || '').toLowerCase()));
      for (const r of _importModsCtx.rows) {
        const hit = (r.fileName && existingFiles.has(r.fileName.toLowerCase()))
          || existingNames.has(r.name.toLowerCase());
        if (hit) {
          r.checkbox.checked = false;
          r.checkbox.disabled = true;
          r.rowEl.classList.add('is-disabled');
          _imSetBadge(r, 'ok', 'Installed');
        }
      }
      _imUpdateCount();
    }).catch(() => {});
  }
}

function closeImportModsOverlay() {
  const overlay = document.getElementById('import-mods-overlay');
  if (overlay) overlay.classList.add('hidden');
  _importModsCtx = null;
}

async function _imSearchProjectId(name, fileName) {
  const query = (name || fileName || '').replace(/\.jar$/i, '').replace(/[-_]+/g, ' ').trim();
  if (!query || !api.discoverSearch) return '';
  try {
    const res = await api.discoverSearch(query, 'mod', null, null, null, null, null, false, 0, 5, 'modrinth');
    const hits = (res && (res.hits || res.results || res)) || [];
    if (Array.isArray(hits) && hits.length > 0) {
      return hits[0].project_id || hits[0].id || '';
    }
  } catch {
    return '';
  }
  return '';
}

function initImportModsOverlayEvents() {
  const closeBtn = document.getElementById('btn-close-import-mods');
  const cancelBtn = document.getElementById('btn-cancel-import-mods');
  const allBtn = document.getElementById('btn-import-mods-all');
  const noneBtn = document.getElementById('btn-import-mods-none');
  const searchEl = document.getElementById('import-mods-search');
  const confirmBtn = document.getElementById('btn-import-mods-confirm');

  if (closeBtn) closeBtn.addEventListener('click', closeImportModsOverlay);
  if (cancelBtn) cancelBtn.addEventListener('click', closeImportModsOverlay);

  if (allBtn) {
    allBtn.addEventListener('click', () => {
      if (!_importModsCtx) return;
      for (const r of _importModsCtx.rows) {
        if (!r.checkbox.disabled && !r.rowEl.classList.contains('hidden')) r.checkbox.checked = true;
      }
      _imUpdateCount();
    });
  }

  if (noneBtn) {
    noneBtn.addEventListener('click', () => {
      if (!_importModsCtx) return;
      for (const r of _importModsCtx.rows) {
        if (!r.checkbox.disabled && !r.rowEl.classList.contains('hidden')) r.checkbox.checked = false;
      }
      _imUpdateCount();
    });
  }

  if (searchEl) {
    searchEl.addEventListener('input', () => {
      if (!_importModsCtx) return;
      const q = searchEl.value.trim().toLowerCase();
      for (const r of _importModsCtx.rows) {
        const match = !q || r.name.toLowerCase().includes(q) || r.fileName.toLowerCase().includes(q);
        r.rowEl.classList.toggle('hidden', !match);
      }
    });
  }

  if (confirmBtn) {
    confirmBtn.addEventListener('click', async () => {
      if (!_importModsCtx || _importModsCtx.busy) return;
      const { targetInstance, rows } = _importModsCtx;
      const selected = rows.filter(r => r.checkbox.checked && !r.checkbox.disabled);
      if (selected.length === 0) return;

      _importModsCtx.busy = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Importing…';

      const progressEl = document.getElementById('import-mods-progress');
      const progressLabel = document.getElementById('import-mods-progress-label');
      const progressBar = document.getElementById('import-mods-progress-bar');
      const progressPct = document.getElementById('import-mods-progress-pct');
      if (progressEl) progressEl.classList.remove('hidden');

      const loader = (targetInstance.loader && targetInstance.loader !== 'vanilla') ? targetInstance.loader : 'fabric';
      const mcVersion = targetInstance.minecraft_version;
      const directory = _imTargetDir(targetInstance);

      let done = 0;
      let ok = 0;
      let failed = 0;

      for (const r of selected) {
        try {
          if (!r.modrinthId) {
            _imSetBadge(r, 'busy', 'Searching…');
            r.modrinthId = await _imSearchProjectId(r.name, r.fileName);
          }
          if (!r.modrinthId) {
            failed++;
            _imSetBadge(r, 'err', 'Not found');
          } else {
            _imSetBadge(r, 'busy', 'Resolving…');
            const info = await resolvePresetModDownload(r.modrinthId, loader, mcVersion);
            if (!info || !info.url) {
              failed++;
              _imSetBadge(r, 'err', 'No version');
            } else {
              _imSetBadge(r, 'busy', 'Installing…');
              await api.discoverDownload(directory, 'mod', info.url, info.file_name || r.fileName || `${r.name}.jar`, null);
              ok++;
              r.checkbox.checked = false;
              r.checkbox.disabled = true;
              r.rowEl.classList.add('is-disabled');
              _imSetBadge(r, 'ok', 'Installed');
            }
          }
        } catch (e) {
          failed++;
          _imSetBadge(r, 'err', 'Failed');
          console.error('Import mod failed:', r.name, e);
        }

        done++;
        const pct = Math.round((done / selected.length) * 100);
        if (progressLabel) progressLabel.textContent = `Imported ${done} / ${selected.length}`;
        if (progressBar) progressBar.style.width = `${pct}%`;
        if (progressPct) progressPct.textContent = `${pct}%`;
      }

      if (typeof loadModInstances === 'function') {
        loadModInstances().then(() => (typeof loadMods === 'function' ? loadMods() : null)).catch(() => {});
      }

      if (failed === 0) {
        showToast(`Installed ${ok} mod(s) successfully.`, 'success', 'Import complete');
      } else {
        showToast(`Installed ${ok} mod(s), ${failed} failed.`, 'warning', 'Import finished');
      }
      // Close 2 seconds after finishing, unless the user already closed it
      // (or opened a new import) in the meantime.
      const finishedCtx = _importModsCtx;
      setTimeout(() => {
        if (finishedCtx && _importModsCtx === finishedCtx && !finishedCtx.busy) closeImportModsOverlay();
      }, 2000);

      if (_importModsCtx) _importModsCtx.busy = false;
      confirmBtn.textContent = 'Import Selected';
      _imUpdateCount();
    });
  }
}


function initDiscoverTabIfNeeded() {
  if (!discoverState.loaded) {
    discoverState.loaded = true;
    discoverState.syncedInstanceId = selectedInstanceId;
    populateDiscoverInstanceSelect();
    populateDiscoverGameVersions();
    populateDiscoverCategories();
    populateDiscoverResolutions();
    populateDiscoverLicenses();
    applyInstanceFiltersToDiscover(currentDiscoverTargetInstance());
    // Returned so the startup pre-warm can wait for the first results to render.
    return performDiscoverSearch();
  }
  if (discoverState.syncedInstanceId !== selectedInstanceId) {
    discoverState.syncedInstanceId = selectedInstanceId;
    populateDiscoverInstanceSelect();
    applyInstanceFiltersToDiscover(currentDiscoverTargetInstance());
    performDiscoverSearch();
  }
}

function populateDiscoverInstanceSelect() {
  const sel = document.getElementById('discover-target-instance');
  if (!sel) return;
  const instances = getInstances();
  sel.innerHTML = '<option value="">Any instance / version…</option>';
  instances.forEach(inst => {
    const opt = document.createElement('option');
    opt.value = inst.version_id;
    opt.textContent = inst.name || inst.version_id;
    if (inst.version_id === selectedInstanceId) opt.selected = true;
    sel.appendChild(opt);
  });
}

function currentDiscoverTargetInstance() {
  const sel = document.getElementById('discover-target-instance');
  const id = (sel && sel.value) ? sel.value : selectedInstanceId;
  if (!id) return null;
  return getInstances().find(i => i.version_id === id) || null;
}

function applyInstanceFiltersToDiscover(inst) {
  if (!inst) return false;
  if (settings && settings.auto_apply_instance_filters_in_discover === false) return false;

  let changed = false;

  if (discoverState.type === 'mod') {
    const loaderValue = (inst.loader || 'vanilla').toLowerCase();
    const nextLoader = ['fabric', 'forge', 'neoforge', 'quilt'].includes(loaderValue) ? loaderValue : 'any';
    if (discoverState.loader !== nextLoader) {
      discoverState.loader = nextLoader;
      updateDiscoverLoaderPillsUI();
      changed = true;
    }
  }

  const gameVersion = inst.minecraft_version || '';
  // Modpacks and Shaders do not auto-override the Minecraft version — let the user pick freely
  if (discoverState.type !== 'modpack' && discoverState.type !== 'shader' && gameVersion && discoverState.gameVersion !== gameVersion) {
    discoverState.gameVersion = gameVersion;
    const gvSelect = document.getElementById('discover-game-version-select');
    if (gvSelect) gvSelect.value = gameVersion;
    changed = true;
  }

  if (changed) {
    discoverState.page = 1;
  }
  return changed;
}

function showDiscoverSkeletons() {
  const grid = document.getElementById('discover-results');
  if (!grid) return;
  grid.innerHTML = '';
  const count = discoverState.pageSize || 20;
  for (let i = 0; i < count; i++) {
    const sk = document.createElement('div');
    sk.className = 'discover-skeleton';
    sk.innerHTML = `
      <div class="discover-skeleton-banner">
        <div class="discover-skeleton-banner-content">
          <div class="discover-skeleton-top">
            <div class="discover-skeleton-icon"></div>
            <div class="discover-skeleton-info">
              <div class="discover-skeleton-line w-60 skeleton-title"></div>
              <div class="discover-skeleton-line w-35 skeleton-author"></div>
            </div>
          </div>
          <div class="discover-skeleton-desc-lines">
            <div class="discover-skeleton-line w-90"></div>
            <div class="discover-skeleton-line w-75"></div>
          </div>
        </div>
      </div>
      <div class="discover-skeleton-card-body">
        <div class="discover-skeleton-meta">
          <div class="discover-skeleton-stats">
            <div class="discover-skeleton-stat-chip"></div>
            <div class="discover-skeleton-stat-chip"></div>
          </div>
          <div class="discover-skeleton-tags">
            <div class="discover-skeleton-tag-chip"></div>
            <div class="discover-skeleton-tag-chip"></div>
          </div>
        </div>
        <div class="discover-skeleton-footer">
          <div class="discover-skeleton-input"></div>
          <div class="discover-skeleton-btn"></div>
        </div>
      </div>
    `;
    grid.appendChild(sk);
  }
}

function updateDiscoverPagination() {
  const prevBtn = document.getElementById('discover-prev-page');
  const nextBtn = document.getElementById('discover-next-page');
  const info = document.getElementById('discover-page-info');
  const countLabel = document.getElementById('discover-results-count');
  const totalPages = Math.max(1, Math.ceil(discoverState.totalHits / discoverState.pageSize));
  
  if (info) info.textContent = `Page ${discoverState.page} of ${totalPages}`;
  if (prevBtn) prevBtn.disabled = discoverState.page <= 1;
  if (nextBtn) nextBtn.disabled = discoverState.page >= totalPages;
  const typeLabel = discoverState.type === 'modpack' ? 'modpacks' : discoverState.type === 'mod' ? 'mods' : discoverState.type === 'shader' ? 'shaders' : discoverState.type === 'world' ? 'worlds' : 'resourcepacks';
  if (countLabel) countLabel.textContent = `${formatDiscoverCount(discoverState.totalHits)} ${typeLabel}`;
}

// Live status pill inside the Discover search box — says what the search is
// doing right now instead of a button: idle / waiting for you to stop typing /
// searching / results / error.
function setDiscoverSearchStatus(state, text) {
  const el = document.getElementById('discover-search-status');
  if (!el) return;
  el.dataset.state = state;
  el.dataset.platform = discoverState.platform === 'curseforge' ? 'curseforge' : 'modrinth';
  const t = el.querySelector('.dss-text');
  if (t) t.textContent = text;
}
function discoverIdleStatusText() {
  return 'Type to search';
}

async function performDiscoverSearch() {
  const grid = document.getElementById('discover-results');
  if (!grid) return;
  // Grab a generation token.  If a newer search starts before this one
  // resolves, the token will be stale and the result is silently dropped,
  // leaving the newer search's output intact instead of overwriting it.
  const myGeneration = ++discoverSearchGeneration;
  showDiscoverSkeletons();
  const searchBox = document.querySelector('.discover-search-box');
  if (searchBox) searchBox.classList.add('is-searching');
  setDiscoverSearchStatus('searching', 'Searching…');

  const isShader = discoverState.type === 'shader';
  const wantsLoaderEnv = discoverState.type === 'mod' || discoverState.type === 'modpack';
  const loaderFilter = isShader
    ? (discoverState.shaderLoader !== 'any' ? discoverState.shaderLoader : null)
    : (wantsLoaderEnv && discoverState.loader !== 'any' ? discoverState.loader : null);
  const gameVersion = discoverState.gameVersion || null;
  
  let combinedCategories = [...discoverState.categories];
  if (discoverState.type === 'resourcepack' && discoverState.resolution) {
    combinedCategories.push(discoverState.resolution);
  } else if (isShader) {
    if (discoverState.performanceImpact) {
      combinedCategories.push(discoverState.performanceImpact);
    }
    if (discoverState.features && discoverState.features.length > 0) {
      combinedCategories.push(...discoverState.features);
    }
  }
  const categoriesFilter = combinedCategories.length > 0 ? combinedCategories : null;

  try {
    const result = await api.discoverSearch(
      discoverState.query,
      discoverState.type,
      loaderFilter,
      gameVersion,
      categoriesFilter,
      (wantsLoaderEnv && discoverState.environment !== 'any') ? discoverState.environment : null,
      discoverState.license || null,
      discoverState.openSourceOnly,
      discoverState.page,
      discoverState.pageSize,
      discoverState.platform || 'modrinth'
    );
    // Drop results from a superseded search (a newer search has since started).
    if (myGeneration !== discoverSearchGeneration) return;
    discoverState.totalHits = result.total_hits || 0;
    renderDiscoverResults(result.hits || []);
    updateDiscoverPagination();
    const n = discoverState.totalHits;
    setDiscoverSearchStatus('done', n > 0 ? `${formatDiscoverCount(n)} result${n === 1 ? '' : 's'}` : 'No results');
  } catch (e) {
    if (myGeneration !== discoverSearchGeneration) return;
    setDiscoverSearchStatus('error', 'Search failed');
    renderDiscoverSearchError(grid, String(e), myGeneration);
  } finally {
    // Only the newest search owns the spinner.
    if (myGeneration === discoverSearchGeneration && searchBox) searchBox.classList.remove('is-searching');
  }
}


const DISCOVER_API_STATE_LABELS = {
  online: 'Online',
  limited: 'Rate limited',
  no_key: 'No API key',
  invalid_key: 'Key rejected',
  down: 'Unreachable',
};

const DAE_ICON_ALERT = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.5l9.5 16.5h-19L12 3.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 10v4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="17.4" r="1.1" fill="currentColor"/></svg>';
const DAE_ICON_RETRY = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v4.5h-4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const DAE_ICON_PULSE = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 12h4l2.5-6 4 12 2.5-6H21" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// Turn a raw backend error into a short human headline (raw text stays in the details toggle).
function discoverFriendlyError(raw) {
  const m = String(raw || '').toLowerCase();
  if (/429|rate.?limit|too many/.test(m)) return { title: 'Rate limited', hint: 'The service is asking us to slow down. Wait a moment and try again.' };
  if (/401|403|api key|unauthor|forbidden/.test(m)) return { title: 'Access denied', hint: 'The API rejected the request. Check the API key in Settings.' };
  if (/timed? ?out|timeout/.test(m)) return { title: 'Request timed out', hint: 'The service took too long to respond.' };
  if (/5\d\d|bad gateway|unavailable|server error/.test(m)) return { title: 'Service having problems', hint: 'The service returned a server error. It is usually temporary.' };
  if (/dns|connect|network|offline|resolve|unreachable|error sending request/.test(m)) return { title: "Can't reach the server", hint: 'Check your internet connection, firewall or VPN.' };
  return { title: 'Search failed', hint: 'Something went wrong while contacting the mod platform.' };
}

function discoverApiStatusRowsHtml(services) {
  return services.map((svc) => {
    const state = DISCOVER_API_STATE_LABELS[svc.state] ? svc.state : 'down';
    const label = DISCOVER_API_STATE_LABELS[state];
    const ms = (svc.latency_ms != null && state !== 'no_key') ? `<span class="dae-ms">${svc.latency_ms} ms</span>` : '';
    return `
      <div class="dae-row" data-state="${state}" data-service="${discoverEscape(svc.id)}">
        <span class="dae-dot"></span>
        <div class="dae-info">
          <span class="dae-name">${discoverEscape(svc.name)}</span>
          <span class="dae-detail">${discoverEscape(svc.detail || '')}</span>
        </div>
        ${ms}
        <span class="dae-badge">${label}</span>
      </div>`;
  }).join('');
}

const DAE_CHECKING_HTML = '<div class="dae-checking"><span class="mini-spinner"></span>Checking API status…</div>';

// Shown in place of the results grid when a search fails: a clear error card,
// plus a live Modrinth / CurseForge API status so it's obvious which side is
// the problem.
function renderDiscoverSearchError(grid, message, generation) {
  const friendly = discoverFriendlyError(message);
  const raw = String(message || '').replace(/^Error:\s*/, '').trim();
  grid.innerHTML = `
    <div class="empty-state discover-api-error">
      <div class="dae-card">
        <div class="dae-head">
          <span class="dae-head-icon">${DAE_ICON_ALERT}</span>
          <div class="dae-head-text">
            <div class="dae-title">${discoverEscape(friendly.title)}</div>
            <div class="dae-hint">${discoverEscape(friendly.hint)}</div>
          </div>
        </div>
        ${raw ? `<details class="dae-details"><summary>Technical details</summary><pre class="dae-message">${discoverEscape(raw)}</pre></details>` : ''}
        <div class="dae-section">
          <div class="dae-section-head">
            <span class="dae-section-title">${DAE_ICON_PULSE}Service status</span>
            <span class="dae-summary" id="discover-api-summary" data-tone="idle"></span>
          </div>
          <div class="dae-status-list" id="discover-api-status-list">${DAE_CHECKING_HTML}</div>
        </div>
        <div class="dae-actions">
          <button type="button" class="dae-btn dae-btn-primary" id="discover-api-retry">${DAE_ICON_RETRY}Retry search</button>
          <button type="button" class="dae-btn dae-btn-ghost" id="discover-api-recheck">Recheck status</button>
        </div>
      </div>
    </div>`;

  const list = grid.querySelector('#discover-api-status-list');
  const summary = grid.querySelector('#discover-api-summary');
  const recheck = grid.querySelector('#discover-api-recheck');
  const loadStatus = async () => {
    if (list) list.innerHTML = DAE_CHECKING_HTML;
    if (summary) { summary.dataset.tone = 'idle'; summary.textContent = ''; }
    if (recheck) recheck.disabled = true;
    try {
      const services = (await api.discoverApiStatus()) || [];
      // Ignore if a newer search replaced this panel in the meantime.
      if (generation !== discoverSearchGeneration || !list.isConnected) return;
      list.innerHTML = discoverApiStatusRowsHtml(services);
      if (summary && services.length) {
        const total = services.length;
        const ok = services.filter((s) => s.state === 'online').length;
        summary.dataset.tone = ok === total ? 'ok' : ok === 0 ? 'bad' : 'warn';
        summary.textContent = ok === total ? 'All operational' : `${ok} of ${total} operational`;
      }
    } catch (err) {
      if (!list.isConnected) return;
      list.innerHTML = `<div class="dae-checking dae-checking-error">Couldn't check API status: ${discoverEscape(String(err))}</div>`;
    } finally {
      if (recheck && recheck.isConnected) recheck.disabled = false;
    }
  };
  loadStatus();

  grid.querySelector('#discover-api-retry')?.addEventListener('click', () => performDiscoverSearch());
  recheck?.addEventListener('click', loadStatus);
}

function renderDiscoverResults(hits) {
  const grid = document.getElementById('discover-results');
  if (!grid) return;
  grid.innerHTML = '';
  if (hits.length === 0) {
    grid.innerHTML = `<div class="empty-state"><span class="empty-icon">${ICON_SEARCH_EMPTY_SVG}</span><span>No results found</span></div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  hits.forEach((hit, index) => frag.appendChild(buildDiscoverCard(hit, index)));
  grid.appendChild(frag);
}

function formatDiscoverCount(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

function formatDiscoverRelativeDate(iso) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diffMs = Date.now() - then;
  const day = 86400000;
  const days = Math.floor(diffMs / day);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

function discoverSideLabel(hit) {
  const c = hit.client_side, s = hit.server_side;
  const req = (v) => v === 'required';
  const opt = (v) => v === 'optional';
  if (req(c) && req(s)) return 'Client + Server';
  if (req(c) && !req(s) && !opt(s)) return 'Client only';
  if (req(s) && !req(c) && !opt(c)) return 'Server only';
  if ((req(c) || opt(c)) && (req(s) || opt(s))) return 'Client + Server';
  if (req(c) || opt(c)) return 'Client';
  if (req(s) || opt(s)) return 'Server';
  return '';
}

function discoverSideBadgeVariant(label) {
  if (!label) return '';
  const l = label.toLowerCase();
  if (l.includes('+')) return 'discover-card-badge-both';
  if (l.includes('client')) return 'discover-card-badge-client';
  if (l.includes('server')) return 'discover-card-badge-server';
  return '';
}

const DISCOVER_LOADER_TAGS = new Set(['fabric', 'forge', 'neoforge', 'quilt']);

function discoverTagVariant(tag) {
  const t = (tag || '').toLowerCase();
  if (DISCOVER_LOADER_TAGS.has(t)) return `discover-card-tag--${t}`;
  if (t === 'client') return 'discover-card-tag--client';
  if (t === 'server') return 'discover-card-tag--server';
  return '';
}

// Search hits carry no source field. CurseForge project ids are purely
// numeric (the backend routes on the same rule), Modrinth ids are not.
function setDownloadBtnPlatform(btn, hit) {
  const isCurseForge = /^\d+$/.test(String(hit.project_id));
  btn.classList.toggle('platform-curseforge', isCurseForge);
  btn.classList.toggle('platform-modrinth', !isCurseForge);
}

const discoverVersionCache = new Map();

const discoverVersionInflight = new Map();

async function fetchProjectVersions(projectId) {
  if (discoverVersionCache.has(projectId)) {
    return discoverVersionCache.get(projectId);
  }
  if (discoverVersionInflight.has(projectId)) {
    return discoverVersionInflight.get(projectId);
  }
  const p = (async () => {
    try {
      const versions = await api.discoverGetVersions(projectId, null, null);
      discoverVersionCache.set(projectId, versions || []);
      return versions || [];
    } finally {
      discoverVersionInflight.delete(projectId);
    }
  })();
  discoverVersionInflight.set(projectId, p);
  return p;
}

// Native <select> popups (WebView2 / WebKitGTK) are a snapshot: if the
// <option>s are swapped while the popup is open, the open popup keeps showing
// the old "Loading versions…" row even though the element itself is already
// updated. After the real versions arrive we close and re-open the popup so
// it shows what is actually in the select.
function refreshOpenSelectPopup(sel) {
  if (!sel || !sel.isConnected || document.activeElement !== sel) return;
  try {
    sel.blur();
    requestAnimationFrame(() => {
      if (!sel.isConnected) return;
      sel.focus({ preventScroll: true });
      if (typeof sel.showPicker === 'function') {
        try { sel.showPicker(); } catch (_) { /* needs a user gesture on some engines */ }
      }
    });
  } catch (_) {}
}

// Returns the same promise to every caller while a load is in flight, so
// focus + mousedown + hover + "Download" all wait on ONE request instead of
// the later callers returning early and seeing a half-filled select.
function populateVersionSelect(hit, versionSelect, downloadBtn) {
  if (versionSelect._loaded) return Promise.resolve();
  if (versionSelect._populatePromise) return versionSelect._populatePromise;

  const token = versionSelect._populateToken = (versionSelect._populateToken || 0) + 1;
  versionSelect._populatePromise = (async () => {
    versionSelect.innerHTML = '<option value="">Loading versions…</option>';
    versionSelect.dataset.loading = '1';
    try {
      const versions = await fetchProjectVersions(hit.project_id);
      // The card may have been scrolled out of view and torn down while we
      // were waiting; nothing to update then (the cache is already filled,
      // so the re-rendered card loads instantly next time).
      if (!versionSelect.isConnected || versionSelect._populateToken !== token) return;

      if (!versions || versions.length === 0) {
        versionSelect.innerHTML = '<option value="">No versions available</option>';
        versionSelect._loaded = true;
        if (downloadBtn) downloadBtn.disabled = true;
        return;
      }
      const target = currentDiscoverTargetInstance();
      versionSelect.innerHTML = '';

      const isPack = hit.project_type === 'modpack' || discoverState.type === 'modpack';
      const filterMc = (discoverState.gameVersion || '').trim();
      const filterLoader = (discoverState.loader || '').trim().toLowerCase();

      const frag = document.createDocumentFragment();
      versions.slice(0, 100).forEach(v => {
        const primaryFile = (v.files && v.files.find(f => f.primary)) || (v.files && v.files[0]);
        if (!primaryFile) return;
        const opt = document.createElement('option');
        opt.value = v.id;
        const latestGameVersion = (v.game_versions && v.game_versions[v.game_versions.length - 1]) || '';
        const loadersList = (v.loaders || []).map(l => loaderLabel(l) || l).join(', ');

        let compatible = isDiscoverVersionCompatible(v, hit, target);
        // For modpacks, additionally filter by active search filters if set,
        // but never mark them red/incompatible — just deprioritize in the list.
        let packFiltered = false;
        if (isPack) {
          if (filterMc && v.game_versions && !v.game_versions.includes(filterMc)) {
            packFiltered = true;
          }
          if (filterLoader && v.loaders && !v.loaders.some(l => l.toLowerCase() === filterLoader)) {
            packFiltered = true;
          }
        }

        const labelPrefix = v.name && v.name !== v.version_number ? `${v.name}` : `${v.version_number}`;
        const loaderPart = loadersList ? ` · ${loadersList}` : '';
        const mcPart = latestGameVersion ? ` (MC ${latestGameVersion}${loaderPart})` : '';

        // Resource packs and shaders are never marked incompatible. A version
        // for another MC release is only skipped when picking the default.
        const neverMarked = ['resourcepack', 'shader'].includes(hit.project_type || discoverState.type);
        if (neverMarked && !compatible) opt.dataset.otherMc = '1';

        // Modpacks: never show "Incompatible" — they always work regardless of game/loader filter
        if (!isPack && !neverMarked && !compatible) {
          opt.textContent = `${labelPrefix}${mcPart} — Incompatible`;
          opt.style.color = 'var(--danger)';
          opt.dataset.incompatible = '1';
        } else {
          opt.textContent = `${labelPrefix}${mcPart}`;
          // Slightly dim pack versions that don't match current filters (but still selectable)
          if (isPack && packFiltered) {
            opt.style.opacity = '0.55';
            opt.dataset.packFiltered = '1';
          }
        }
        opt.dataset.fileUrl = primaryFile.url;
        opt.dataset.fileName = primaryFile.filename;
        frag.appendChild(opt);
      });
      versionSelect.appendChild(frag);

      const firstCompatible = Array.from(versionSelect.options).find(o => !o.dataset.incompatible && !o.dataset.otherMc);
      if (firstCompatible) {
        firstCompatible.selected = true;
        versionSelect.value = firstCompatible.value;
      } else if (versionSelect.options.length > 0) {
        versionSelect.options[0].selected = true;
        versionSelect.value = versionSelect.options[0].value;
      }
      versionSelect._loaded = true;
      versionSelect.dispatchEvent(new Event('change', { bubbles: true }));
      if (downloadBtn) downloadBtn.disabled = false;
      refreshOpenSelectPopup(versionSelect);
    } catch (e) {
      if (versionSelect.isConnected && versionSelect._populateToken === token) {
        versionSelect.innerHTML = '<option value="">Failed to load versions — click to retry</option>';
      }
      versionSelect._loaded = false;
    } finally {
      if (versionSelect._populateToken === token) {
        delete versionSelect.dataset.loading;
        versionSelect._populatePromise = null;
      }
    }
  })();

  return versionSelect._populatePromise;
}

let discoverVirtualObserver = null;

function getDiscoverVirtualObserver() {
  if (!discoverVirtualObserver) {
    const root = document.querySelector('.discover-scroll-area') || document.getElementById('tab-discover');
    discoverVirtualObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const card = entry.target;
        if (entry.isIntersecting) {
          if (!card._isRendered) {
            renderCardContent(card);
          }
        } else {
          if (card._isRendered) {
            unloadCardContent(card);
          }
        }
      });
    }, {
      root: root || null,
      rootMargin: '180px 0px',
      threshold: 0,
    });
  }
  return discoverVirtualObserver;
}

function renderCardContent(card) {
  const hit = card._hit;
  if (!hit || card._isRendered) return;
  card._isRendered = true;
  card.classList.remove('is-unloaded');

  if (!card._hasEverRendered) {
    card._hasEverRendered = true;
    const idx = typeof card._staggerIndex === 'number' ? card._staggerIndex : 0;
    const delayMs = Math.min(idx * 30, 240);
    card.style.setProperty('--card-stagger-delay', `${delayMs}ms`);
    card.classList.add('card-appear');
    card.addEventListener('animationend', () => {
      card.classList.remove('card-appear');
      card.style.removeProperty('--card-stagger-delay');
    }, { once: true });
  }

  const iconHtml = hit.icon_url
    ? `<img src="${discoverEscape(hit.icon_url)}" alt="" draggable="false" loading="lazy" decoding="async" />`
    : ICON_UNKNOWN_SVG;

  const sideLabel = discoverSideLabel(hit);
  const sideVariant = discoverSideBadgeVariant(sideLabel);
  const updatedLabel = formatDiscoverRelativeDate(hit.date_modified);
  const loaderTags = (hit.categories || []).filter(c => DISCOVER_LOADER_TAGS.has((c || '').toLowerCase()));
  const contentCats = (hit.display_categories && hit.display_categories.length ? hit.display_categories : hit.categories) || [];
  const otherTags = contentCats.filter(c => !DISCOVER_LOADER_TAGS.has((c || '').toLowerCase()));
  const allTags = [...loaderTags, ...otherTags.slice(0, 3)];
  const capitalize = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const tagsHtml = allTags.map(c => `<span class="discover-card-tag ${discoverTagVariant(c)}">${discoverEscape(capitalize(c))}</span>`).join('');

  // Banner: use the project's actual designated banner image — Modrinth's
  // search index exposes this separately as `featured_gallery` (the one
  // image the developer picked to represent the project), which is not
  // the same as `gallery[0]` (all gallery images, in no particular
  // order — using that showed a random screenshot instead of the real
  // banner). Falls back to a gradient built from the accent color, and
  // finally to a plain neutral gradient — this sits BEHIND the icon,
  // title, author and description (with a dark scrim so text stays
  // legible). The stats/tags row and the version/download footer below it
  // stay on the card's normal flat background, unchanged.
  const galleryImage = hit.featured_gallery || null;
  let bannerStyle = '';
  if (galleryImage) {
    bannerStyle = `style="background-image:url('${discoverEscape(galleryImage)}')"`;
  } else if (typeof hit.color === 'number') {
    const hex = '#' + (hit.color >>> 0).toString(16).padStart(6, '0').slice(-6);
    bannerStyle = `style="background:linear-gradient(135deg, ${hex}, #16161a)"`;
  }

  const isModpack = hit.project_type === 'modpack';
  card.innerHTML = `
    <div class="discover-card-banner-area${galleryImage ? ' has-image' : ''}" ${bannerStyle}>
      <div class="discover-card-banner-overlay"></div>
      <div class="discover-card-banner-content">
        <div class="discover-card-top">
          <div class="discover-card-icon">${iconHtml}</div>
          <div class="discover-card-info">
            <span class="discover-card-title" title="${discoverEscape(hit.title)}">${discoverEscape(hit.title)}</span>
            <div class="discover-card-author">by ${discoverEscape(hit.author)}</div>
          </div>
        </div>
        <div class="discover-card-desc">${discoverEscape(hit.description || '')}</div>
      </div>
    </div>
    <div class="discover-card-body">
      <div class="discover-card-meta">
        <div class="discover-card-stats">
          <span>⬇ ${formatDiscoverCount(hit.downloads)}</span>
          <span>♥ ${formatDiscoverCount(hit.follows)}</span>
          ${updatedLabel ? `<span>↻ ${discoverEscape(updatedLabel)}</span>` : ''}
        </div>
        ${tagsHtml ? `<div class="discover-card-tags">${tagsHtml}</div>` : ''}
      </div>
      <div class="discover-card-footer">
        <select class="input-field discover-version-select" data-project-id="${discoverEscape(hit.project_id)}">
          <option value="__latest__">✦ Latest Compatible Version</option>
        </select>
        ${isModpack ? `<button class="discover-card-menu-btn" type="button" title="More options" aria-label="More options">⋯</button>` : ''}
        <button class="btn-accent btn-sm discover-download-btn" data-project-id="${discoverEscape(hit.project_id)}">${isModpack ? 'Install' : 'Download'}</button>
      </div>
    </div>
  `;

  const versionSelect = card.querySelector('.discover-version-select');
  const downloadBtn = card.querySelector('.discover-download-btn');
  const menuBtn = card.querySelector('.discover-card-menu-btn');

  if (downloadBtn) {
    setDownloadBtnPlatform(downloadBtn, hit);
  }

  if (!isModpack && selectedInstanceId && downloadBtn) {
    const inst = getInstances().find(i => i.version_id === selectedInstanceId);
    if (inst && inst.directory) {
      if (!window._discoverInstalledCache || window._discoverInstalledCache.dir !== inst.directory) {
        window._discoverInstalledCache = {
          dir: inst.directory,
          promise: api.listMods(inst.directory).then((mods) => {
            const set = new Set();
            (mods || []).forEach((m) => {
              if (m.project_id) set.add(String(m.project_id).toLowerCase());
              if (m.mod_id) set.add(String(m.mod_id).toLowerCase());
              if (m.slug) set.add(String(m.slug).toLowerCase());
              if (m.name) set.add(String(m.name).toLowerCase());
            });
            return set;
          }).catch(() => new Set()),
        };
      }
      window._discoverInstalledCache.promise.then((installedSet) => {
        const keys = [hit.project_id, hit.slug, hit.title].filter(Boolean).map(k => String(k).toLowerCase());
        if (keys.some(k => installedSet.has(k))) {
          downloadBtn.textContent = 'Already Downloaded';
          downloadBtn.disabled = true;
          downloadBtn.classList.add('discover-already-downloaded');
        }
      });
    }
  }

  versionSelect.addEventListener('focus', () => populateVersionSelect(hit, versionSelect, downloadBtn));
  versionSelect.addEventListener('mousedown', () => populateVersionSelect(hit, versionSelect, downloadBtn));
  // Start loading as soon as the pointer is over the footer (after a short
  // dwell so scrolling past a card doesn't fire a request per card).
  let hoverTimer = null;
  const footerEl = card.querySelector('.discover-card-footer');
  if (footerEl) {
    footerEl.addEventListener('pointerenter', () => {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => populateVersionSelect(hit, versionSelect, downloadBtn), 150);
    });
    footerEl.addEventListener('pointerleave', () => clearTimeout(hoverTimer));
  }
  downloadBtn.addEventListener('click', () => downloadDiscoverSelection(hit, versionSelect, downloadBtn));

  if (menuBtn) {
    menuBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    menuBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      showCustomMenu(rect.left, rect.bottom + 4, [
        {
          type: 'item',
          label: 'Install / Configure…',
          onClick: () => downloadDiscoverSelection(hit, versionSelect, downloadBtn),
        },
      ]);
    });
  }
}

function unloadCardContent(card) {
  if (!card._isRendered) return;
  card._isRendered = false;
  card.classList.add('is-unloaded');
  card.innerHTML = '';
}

// Web page of a Discover project. CurseForge IDs are purely numeric, Modrinth
// IDs aren't (same test the backend uses).
function discoverProjectUrl(projectId, projectType, slug) {
  if (!slug) return '';
  if (/^\d+$/.test(String(projectId))) {
    const section = {
      mod: 'mc-mods',
      modpack: 'modpacks',
      resourcepack: 'texture-packs',
      shader: 'shaders',
      world: 'worlds',
      datapack: 'data-packs',
    }[projectType] || 'mc-mods';
    return `https://www.curseforge.com/minecraft/${section}/${slug}`;
  }
  return `https://modrinth.com/${projectType || 'mod'}/${slug}`;
}

function createVirtualDiscoverCard(hit, index = 0) {
  const card = document.createElement('div');
  card.className = 'discover-card is-unloaded';
  card.dataset.projectId = hit.project_id;
  card.draggable = true; // drag out as a link, see initNativeDragOut()
  card._hit = hit;
  card._isRendered = false;
  card._staggerIndex = index;

  getDiscoverVirtualObserver().observe(card);
  return card;
}

function buildDiscoverCard(hit, index = 0) {
  return createVirtualDiscoverCard(hit, index);
}

// ══════════════════════════════════════════════════════════════════
// DISCOVER PROJECT PAGE MODAL — a lightweight "everything about this
// mod/modpack/resourcepack" view, opened by clicking a Discover card.
// Mirrors what Modrinth's own project page shows (icon, description,
// gallery, links, versions/changelog) without pulling in a full markdown
// library or extra network round-trips beyond the two calls it needs.
// ══════════════════════════════════════════════════════════════════

const discoverProjectDetailsCache = new Map();
let discoverProjectModalCurrentId = null;
let discoverProjectModalCurrentType = null;
let discoverProjectModalCurrentSlug = null;

// Small, dependency-free Markdown → HTML converter. Modrinth project bodies
// are plain GitHub-flavoured Markdown; this covers the subset that actually
// shows up in the wild (headings, bold/italic, links, images, inline code,
// fenced code blocks, blockquotes, lists, hr, line breaks) while always
// escaping raw text first so nothing untrusted can inject markup.
// Tags/attributes we let Modrinth project bodies use as raw HTML instead
// of escaping to plain text. Project descriptions commonly mix Markdown
// with hand-written HTML (banners wrapped in <center>, collapsible
// <details>/<summary> changelists, etc.) — escaping all of it made those
// sections show up as literal "<center>" text instead of rendering.
const DISCOVER_HTML_ALLOWED_TAGS = new Set([
  'center', 'details', 'summary', 'div', 'span', 'p', 'br', 'hr',
  'sub', 'sup', 'small', 'mark', 'kbd', 'img', 'a',
  'b', 'i', 'em', 'strong', 'u', 's', 'strike', 'del',
  'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'blockquote', 'code', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);
const DISCOVER_HTML_ALLOWED_ATTRS = {
  img: ['src', 'alt', 'width', 'height', 'title'],
  a: ['href', 'title'],
  td: ['colspan', 'rowspan'],
  th: ['colspan', 'rowspan'],
};

// Sanitizes one raw HTML tag match (e.g. `<img src="..." onerror="...">`
// or `</center>`) down to just the safe tag + safe attributes, or drops
// it entirely if the tag itself isn't in the allowlist. `<a>` hrefs are
// rewritten to go through the same external-link opener as Markdown
// links rather than navigating in-place.
function discoverSanitizeRawHtmlTag(tagHtml) {
  const closeMatch = tagHtml.match(/^<\/\s*([a-zA-Z][a-zA-Z0-9]*)\s*>$/);
  if (closeMatch) {
    const tag = closeMatch[1].toLowerCase();
    return DISCOVER_HTML_ALLOWED_TAGS.has(tag) ? `</${tag}>` : '';
  }
  const openMatch = tagHtml.match(/^<\s*([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>]*)?)(\/?)\s*>$/);
  if (!openMatch) return '';
  const tag = openMatch[1].toLowerCase();
  if (!DISCOVER_HTML_ALLOWED_TAGS.has(tag)) return '';
  const selfClose = openMatch[3] ? ' /' : '';
  const allowedAttrs = DISCOVER_HTML_ALLOWED_ATTRS[tag] || [];
  let attrs = '';
  const attrRe = /([a-zA-Z0-9-]+)\s*=\s*"([^"]*)"|([a-zA-Z0-9-]+)\s*=\s*'([^']*)'/g;
  let m;
  while ((m = attrRe.exec(openMatch[2] || ''))) {
    const name = (m[1] || m[3] || '').toLowerCase();
    if (!allowedAttrs.includes(name)) continue;
    let value = m[2] !== undefined ? m[2] : m[4];
    if ((name === 'src' || name === 'href') && !/^https?:\/\//i.test(value)) continue;
    value = value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    attrs += name === 'href' ? ` href="#" class="discover-md-link" data-external-url="${value}"` : ` ${name}="${value}"`;
  }
  if (tag === 'a' && !attrs.includes('data-external-url')) return '';
  return `<${tag}${attrs}${selfClose}>`;
}

// True when a line (after markdown link/image processing, but before
// stashed placeholders are restored) is nothing but a single inline
// element — a linked icon image, a bare image, or a raw-HTML passthrough
// tag. Modrinth project bodies often put a row of badge/icon links each
// on its own source line purely for readability; treating every line
// break as a forced <br /> made that row stack vertically instead of
// flowing as the inline row it's meant to be. Consecutive pure-inline
// lines are joined with a space instead of a line break so they wrap
// naturally like any other run of inline elements.
function discoverIsPureInlineLine(line) {
  const t = line.trim();
  return /^(\u0000HTMLTAG\d+\u0000|<a\b[^>]*>\s*\u0000HTMLTAG\d+\u0000\s*<\/a>|<img\b[^>]*\/?>)$/.test(t);
}

function discoverJoinParagraphLines(block) {
  const lines = block.split('\n');
  let out = lines[0] || '';
  for (let i = 1; i < lines.length; i++) {
    const joiner = (discoverIsPureInlineLine(lines[i - 1]) && discoverIsPureInlineLine(lines[i])) ? ' ' : '<br />';
    out += joiner + lines[i];
  }
  return out;
}

function discoverMiniMarkdown(src) {
  if (!src) return '';
  const codeBlocks = [];
  let text = String(src).replace(/\r\n/g, '\n');

  // Stash fenced code blocks first so nothing inside them gets touched.
  text = text.replace(/```[ \t]*\w*\n?([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.push(discoverEscape(code.replace(/\n$/, ''))) - 1;
    return `\u0000CODEBLOCK${idx}\u0000`;
  });

  // Stash sanitized raw HTML tags next (still outside the escape step)
  // so allowlisted tags like <center>/<details>/<img> survive as real
  // markup instead of being turned into visible "&lt;center&gt;" text.
  const htmlTags = [];
  text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^<>]*)?\/?>/g, (m) => {
    const idx = htmlTags.push(discoverSanitizeRawHtmlTag(m)) - 1;
    return `\u0000HTMLTAG${idx}\u0000`;
  });

  text = discoverEscape(text);

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // Images (before links, since the syntax overlaps)
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_, alt, url) => `<img src="${url}" alt="${alt}" loading="lazy" decoding="async" />`);
  // Links
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_, label, url) => `<a href="#" class="discover-md-link" data-external-url="${url}">${label}</a>`);
  // Bold / italic
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // Headings
  text = text.replace(/^######\s?(.+)$/gm, '<h6>$1</h6>');
  text = text.replace(/^#####\s?(.+)$/gm, '<h5>$1</h5>');
  text = text.replace(/^####\s?(.+)$/gm, '<h4>$1</h4>');
  text = text.replace(/^###\s?(.+)$/gm, '<h3>$1</h3>');
  text = text.replace(/^##\s?(.+)$/gm, '<h2>$1</h2>');
  text = text.replace(/^#\s?(.+)$/gm, '<h1>$1</h1>');
  // Horizontal rules
  text = text.replace(/^\s*(---|\*\*\*|___)\s*$/gm, '<hr />');
  // Blockquotes
  text = text.replace(/^>\s?(.+)$/gm, '<blockquote>$1</blockquote>');
  text = text.replace(/(<\/blockquote>)\n(<blockquote>)/g, '$1$2');
  // Lists (unordered + ordered), line by line
  const lines = text.split('\n');
  const out = [];
  let listType = null;
  for (const line of lines) {
    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ul) {
      if (listType !== 'ul') { if (listType) out.push(`</${listType}>`); out.push('<ul>'); listType = 'ul'; }
      out.push(`<li>${ul[1]}</li>`);
    } else if (ol) {
      if (listType !== 'ol') { if (listType) out.push(`</${listType}>`); out.push('<ol>'); listType = 'ol'; }
      out.push(`<li>${ol[1]}</li>`);
    } else {
      if (listType) { out.push(`</${listType}>`); listType = null; }
      out.push(line);
    }
  }
  if (listType) out.push(`</${listType}>`);
  text = out.join('\n');

  // Paragraphs: wrap remaining bare lines/blank-line-separated chunks
  text = text
    .split(/\n{2,}/)
    .map(block => {
      const trimmed = block.trim();
      if (!trimmed) return '';
      if (/^<(h[1-6]|ul|ol|li|blockquote|hr|img|pre)/i.test(trimmed)) return trimmed;
      // A block that's entirely (whitespace around) our HTML-tag
      // placeholders — e.g. a <center>/<details> wrapper — shouldn't be
      // stuffed into a <p>; let it render as the raw block it stands in for.
      if (/^(\u0000HTMLTAG\d+\u0000\s*)+$/.test(trimmed)) return trimmed;
      return `<p>${discoverJoinParagraphLines(trimmed)}</p>`;
    })
    .join('\n');

  // Restore stashed raw HTML tags, then fenced code blocks.
  text = text.replace(/\u0000HTMLTAG(\d+)\u0000/g, (_, i) => htmlTags[Number(i)]);
  text = text.replace(/\u0000CODEBLOCK(\d+)\u0000/g, (_, i) => `<pre><code>${codeBlocks[Number(i)]}</code></pre>`);

  return text;
}

function openExternalLink(url) {
  if (!url) return;
  // Goes through the `open_url_in_browser` Rust command (spawns xdg-open /
  // gio / a browser binary directly, with AppImage-safe env handling) —
  // not window.__TAURI__.shell.open, since the shell plugin/permission
  // isn't set up in this app and window.open() doesn't hand off to an
  // external browser from most webviews (notably WebKitGTK on Linux).
  invoke('open_url_in_browser', { url }).catch((e) => {
    console.error('Failed to open URL in browser:', e);
    // Last-resort fallback in case the command itself is unavailable
    // (e.g. running in a plain browser tab during development).
    window.open(url, '_blank');
  });
}

// Small line-icon set for the Discover project modal (matches the existing
// ICON_*_SVG style: 24x24 viewBox, currentColor strokes, no filled emoji).
const DISCOVER_ICONS = {
  download: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 4v11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="m7.5 11 4.5 4.5L16.5 11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 19h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 20s-7.2-4.4-9.5-9A5 5 0 0 1 12 6.5 5 5 0 0 1 21.5 11c-2.3 4.6-9.5 9-9.5 9Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.5 12a7.5 7.5 0 0 1 12.6-5.5M19.5 12a7.5 7.5 0 0 1-12.6 5.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M17 3.8V7h3.2M7 20.2V17H3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="8.2" stroke="currentColor" stroke-width="1.6"/><path d="M3.8 12h16.4M12 3.8c2 2.2 3.1 5 3.1 8.2s-1.1 6-3.1 8.2c-2-2.2-3.1-5-3.1-8.2s1.1-6 3.1-8.2Z" stroke="currentColor" stroke-width="1.6"/></svg>',
  bug: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="8" y="8.5" width="8" height="9.5" rx="4" stroke="currentColor" stroke-width="1.6"/><path d="M9 8.5 7.3 6.2M15 8.5l1.7-2.3M4.5 12h3M16.5 12h3M5 17l3-1.3M19 17l-3-1.3M12 8.5V6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 5.5c2.2-1 5-1 8 .3v13c-3-1.3-5.8-1.3-8-.3v-13Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M20 5.5c-2.2-1-5-1-8 .3v13c3-1.3 5.8-1.3 8-.3v-13Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.5 6.5h15v9.5h-8.2L7.5 19v-3H4.5v-9.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  discord: '<svg viewBox="0 -28.5 256 256" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M216.856339,16.5966031 C200.285002,8.84328665 182.566144,3.2084988 164.041564,0 C161.766523,4.11318106 159.108624,9.64549908 157.276099,14.0464379 C137.583995,11.0849896 118.072967,11.0849896 98.7430163,14.0464379 C96.9108417,9.64549908 94.1925838,4.11318106 91.8971895,0 C73.3526068,3.2084988 55.6133949,8.86399117 39.0420583,16.6376612 C5.61752293,67.146514 -3.4433191,116.400813 1.08711069,164.955721 C23.2560196,181.510915 44.7403634,191.567697 65.8621325,198.148576 C71.0772151,190.971126 75.7283628,183.341335 79.7352139,175.300261 C72.104019,172.400575 64.7949724,168.822202 57.8887866,164.667963 C59.7209612,163.310589 61.5131304,161.891452 63.2445898,160.431257 C105.36741,180.133187 151.134928,180.133187 192.754523,160.431257 C194.506336,161.891452 196.298154,163.310589 198.110326,164.667963 C191.183787,168.842556 183.854737,172.420929 176.223542,175.320965 C180.230393,183.341335 184.861538,190.991831 190.096624,198.16893 C211.238746,191.588051 232.743023,181.531619 254.911949,164.955721 C260.227747,108.668201 245.831087,59.8662432 216.856339,16.5966031 Z M85.4738752,135.09489 C72.8290281,135.09489 62.4592217,123.290155 62.4592217,108.914901 C62.4592217,94.5396472 72.607595,82.7145587 85.4738752,82.7145587 C98.3405064,82.7145587 108.709962,94.5189427 108.488529,108.914901 C108.508531,123.290155 98.3405064,135.09489 85.4738752,135.09489 Z M170.525237,135.09489 C157.88039,135.09489 147.510584,123.290155 147.510584,108.914901 C147.510584,94.5396472 157.658606,82.7145587 170.525237,82.7145587 C183.391518,82.7145587 193.761324,94.5189427 193.539891,108.914901 C193.539891,123.290155 183.391518,135.09489 170.525237,135.09489 Z"/></svg>',
  scale: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 4v16M8 20h8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M12 6.5 5 8.5l3.3 6.2a3.4 3.4 0 0 0 3.4 0L15 8.5 12 6.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="m5 8.5 14-2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="m12 4.5 2.2 4.9 5.3.6-4 3.7 1.1 5.3L12 16.4l-4.6 2.6 1.1-5.3-4-3.7 5.3-.6L12 4.5Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="m4.5 12.5 5 5 10-11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7 3.5h7l4 4v13H7v-17Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M14 3.5V8h4" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
};

function discoverProjectModalEls() {
  return {
    overlay: document.getElementById('discover-project-overlay'),
    banner: document.getElementById('discover-project-banner'),
    icon: document.getElementById('discover-project-icon'),
    title: document.getElementById('discover-project-title'),
    author: document.getElementById('discover-project-author'),
    typeBadge: document.getElementById('discover-project-type-badge'),
    stats: document.getElementById('discover-project-stats'),
    tags: document.getElementById('discover-project-tags'),
    downloadBtn: document.getElementById('discover-project-download-btn'),
    versionSelect: document.getElementById('discover-project-version-select'),
    body: document.getElementById('discover-project-body'),
    gallery: document.getElementById('discover-project-gallery-section'),
    galleryGrid: document.getElementById('discover-project-gallery'),
    versions: document.getElementById('discover-project-versions-section'),
    versionsList: document.getElementById('discover-project-versions'),
    links: document.getElementById('discover-project-links'),
    skeleton: document.getElementById('discover-project-skeleton'),
    content: document.getElementById('discover-project-content'),
  };
}

function closeDiscoverProjectModal() {
  const { overlay } = discoverProjectModalEls();
  if (!overlay) return;
  discoverProjectModalCurrentId = null;

  // Remove open class — CSS transition slides modal back to translate3d(100%,0,0)
  overlay._dpClosing = true;
  overlay.classList.remove('dp-open');

  const modal = overlay.querySelector('.discover-project-modal');
  let settled = false;
  const done = () => {
    // Guard against a rapid re-open that cleared _dpClosing before we got here
    if (!overlay._dpClosing) return;
    overlay.classList.add('hidden');
  };
  if (modal) {
    const onEnd = (e) => {
      if (e && e.target !== modal) return;
      if (settled) return;
      settled = true;
      modal.removeEventListener('transitionend', onEnd);
      done();
    };
    modal.addEventListener('transitionend', onEnd);
  }
  // Fallback in case transitionend never fires
  setTimeout(() => { if (!settled) { settled = true; done(); } }, 350);
}


// Opens the "project page" panel for a Discover card — a single simple
// scrolling page (icon/title/stats, download row, description, gallery,
// versions/changelog) rather than a tabbed dialog, so it reads like a
// plain project page instead of an app-within-an-app.
async function openDiscoverProjectModal(hit) {
  const els = discoverProjectModalEls();
  if (!els.overlay) return;
  discoverProjectModalCurrentId = hit.project_id;
  discoverProjectModalCurrentType = hit.project_type;
  discoverProjectModalCurrentSlug = hit.slug || hit.project_id;

  // Remove display:none so the panel is in the layout, then force a reflow
  // so the browser commits transform:translate3d(100%,0,0) BEFORE adding the
  // open class that fires the transition. Mirrors openDressingRoomModal exactly.
  // Also cancel any in-flight close transition that might still be running.
  els.overlay._dpClosing = false;
  els.overlay.classList.remove('hidden');
  const modal = els.overlay.querySelector('.discover-project-modal');
  if (modal) void modal.offsetWidth;
  els.overlay.classList.add('dp-open');


  els.skeleton?.classList.remove('hidden');
  els.content?.classList.add('hidden');
  if (els.content) els.content.scrollTop = 0;

  // Fill in what we already know from the card immediately so the panel
  // never looks empty, then replace with the fuller fetched detail.
  populateDiscoverProjectHeader(hit);


  try {
    let details = discoverProjectDetailsCache.get(hit.project_id);
    if (!details) {
      details = await api.discoverGetProjectDetails(hit.project_id);
      discoverProjectDetailsCache.set(hit.project_id, details);
    }
    // The panel may have been closed (or reopened for a different
    // project) while this was in flight — don't clobber it.
    if (discoverProjectModalCurrentId !== hit.project_id) return;
    populateDiscoverProjectModal(hit, details);
    renderDiscoverProjectVersions(hit.project_id);
  } catch (e) {
    if (discoverProjectModalCurrentId !== hit.project_id) return;
    if (els.body) els.body.innerHTML = `<div class="discover-empty">Couldn't load this project: ${discoverEscape(String(e))}</div>`;
  } finally {
    if (discoverProjectModalCurrentId === hit.project_id) {
      els.skeleton?.classList.add('hidden');
      els.content?.classList.remove('hidden');
      // WebKitGTK doesn't reliably keep a scrollTop=0 assignment made
      // while the element was display:none (no layout box to scroll
      // yet) — it can silently snap back to wherever the previous
      // project's panel was scrolled to once this becomes visible
      // again. Re-apply it now that .hidden is gone and the element
      // actually has layout, on the next frame so it lands after the
      // browser reflows the newly-unhidden content.
      if (els.content) {
        els.content.scrollTop = 0;
        requestAnimationFrame(() => { els.content.scrollTop = 0; });
      }
    }
  }
}

function populateDiscoverProjectHeader(hit) {
  const els = discoverProjectModalEls();
  // Banner background — the project's actual designated banner image.
  // Before the full details load, `hit` is just the search hit, whose
  // `featured_gallery` field is that designated image (not `gallery[0]`,
  // which is every gallery image in no particular order). Once details
  // load, `hit.gallery` becomes the fuller {url, featured, ...} array —
  // pick the entry explicitly marked featured there, falling back to the
  // search hit's featured image, then to a plain accent-color gradient.
  if (els.banner) {
    let galleryImage = null;
    if (Array.isArray(hit.gallery) && hit.gallery.length) {
      const featuredEntry = hit.gallery.find(g => g && typeof g === 'object' && g.featured);
      if (featuredEntry) galleryImage = featuredEntry.url;
    }
    if (!galleryImage) galleryImage = hit.featured_gallery || null;
    els.banner.classList.toggle('has-image', !!galleryImage);
    if (galleryImage) {
      els.banner.style.backgroundImage = `url('${galleryImage}')`;
    } else if (typeof hit.color === 'number') {
      const hex = '#' + (hit.color >>> 0).toString(16).padStart(6, '0').slice(-6);
      els.banner.style.backgroundImage = `linear-gradient(135deg, ${hex}, #16161a)`;
    } else {
      els.banner.style.backgroundImage = '';
    }
  }
  if (els.icon) {
    els.icon.innerHTML = hit.icon_url
      ? `<img src="${discoverEscape(hit.icon_url)}" alt="" draggable="false" />`
      : ICON_UNKNOWN_SVG;
  }
  if (els.title) els.title.textContent = hit.title || '';
  if (els.author) els.author.textContent = hit.author ? `by ${hit.author}` : '';
  if (els.typeBadge) els.typeBadge.textContent = capitalizeDiscoverType(hit.project_type);
  if (els.stats) {
    const updatedLabel = formatDiscoverRelativeDate(hit.date_modified);
    els.stats.innerHTML = `
      <span>${DISCOVER_ICONS.download}${formatDiscoverCount(hit.downloads || 0)}</span>
      <span>${DISCOVER_ICONS.heart}${formatDiscoverCount(hit.follows || 0)}</span>
      ${updatedLabel ? `<span>${DISCOVER_ICONS.refresh}${discoverEscape(updatedLabel)}</span>` : ''}
    `;
  }
}

function capitalizeDiscoverType(t) {
  if (!t) return '';
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function populateDiscoverProjectModal(hit, details) {
  const els = discoverProjectModalEls();
  const merged = { ...hit, ...details };
  populateDiscoverProjectHeader(merged);

  // Tags (all categories, not just the 3-tag preview shown on the card)
  if (els.tags) {
    const cats = details.categories || hit.categories || [];
    els.tags.innerHTML = cats
      .map(c => `<span class="discover-card-tag ${discoverTagVariant(c)}">${discoverEscape(capitalizeDiscoverType(c))}</span>`)
      .join('');
  }

  // Description / body
  if (els.body) {
    const md = details.body && details.body.trim() ? details.body : (details.description || hit.description || '');
    els.body.innerHTML = discoverMiniMarkdown(md) || '<div class="discover-empty">No description provided.</div>';
    els.body.querySelectorAll('a.discover-md-link').forEach(a => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openExternalLink(a.dataset.externalUrl);
      });
    });
  }

  // Gallery — only shown at all when there's something to show
  if (els.gallery && els.galleryGrid) {
    const gallery = details.gallery || [];
    if (!gallery.length) {
      els.gallery.classList.add('hidden');
      els.galleryGrid.innerHTML = '';
    } else {
      els.gallery.classList.remove('hidden');
      els.galleryGrid.innerHTML = gallery.map(img => `
        <button type="button" class="discover-gallery-item" data-full="${discoverEscape(img.url)}" title="${discoverEscape(img.title || '')}">
          <img src="${discoverEscape(img.url)}" alt="${discoverEscape(img.title || '')}" loading="lazy" decoding="async" />
        </button>
      `).join('');
      els.galleryGrid.querySelectorAll('.discover-gallery-item').forEach(btn => {
        btn.addEventListener('click', () => openExternalLink(btn.dataset.full));
      });
    }
  }

  // Links (source / issues / wiki / discord / donate / license)
  if (els.links) {
    const linkDefs = [
      ['source_url', 'Source', DISCOVER_ICONS.globe],
      ['issues_url', 'Issues', DISCOVER_ICONS.bug],
      ['wiki_url', 'Wiki', DISCOVER_ICONS.book],
      ['discord_url', 'Discord', DISCOVER_ICONS.discord],
    ];
    let linksHtml = linkDefs
      .filter(([key]) => details[key])
      .map(([key, label, icon]) => `<a href="#" class="discover-project-link" data-external-url="${discoverEscape(details[key])}">${icon}<span>${label}</span></a>`)
      .join('');
    if (details.donation_urls && details.donation_urls.length) {
      linksHtml += `<a href="#" class="discover-project-link" data-external-url="${discoverEscape(details.donation_urls[0])}">${DISCOVER_ICONS.heart}<span>Donate</span></a>`;
    }
    if (details.license) {
      const licenseInner = `${DISCOVER_ICONS.scale}<span>${discoverEscape(details.license)}</span>`;
      linksHtml += details.license_url
        ? `<a href="#" class="discover-project-link" data-external-url="${discoverEscape(details.license_url)}">${licenseInner}</a>`
        : `<span class="discover-project-link discover-project-link-static">${licenseInner}</span>`;
    }
    els.links.innerHTML = linksHtml || '';
    els.links.querySelectorAll('a.discover-project-link[data-external-url]').forEach(a => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openExternalLink(a.dataset.externalUrl);
      });
    });
  }

  // Download row — reuses the exact same version-select + download flow
  // as the card itself, so behaviour (compatibility checks, modpack install
  // pipeline, progress widget…) all stays identical.
  if (els.versionSelect && els.downloadBtn) {
    els.versionSelect.dataset.projectId = hit.project_id;
    els.versionSelect._loaded = false;
    els.versionSelect._populateToken = (els.versionSelect._populateToken || 0) + 1; // orphan any in-flight load for the previous project
    els.versionSelect._populatePromise = null;
    els.versionSelect.innerHTML = '<option value="__latest__">Latest compatible version</option>';
    els.downloadBtn.innerHTML = `${DISCOVER_ICONS.download}<span>${hit.project_type === 'modpack' ? 'Install' : 'Download'}</span>`;
    els.downloadBtn.disabled = false;
    setDownloadBtnPlatform(els.downloadBtn, hit);
    els.versionSelect.onfocus = () => populateVersionSelect(hit, els.versionSelect, els.downloadBtn);
    els.versionSelect.onmousedown = () => populateVersionSelect(hit, els.versionSelect, els.downloadBtn);
    els.downloadBtn.onclick = () => downloadDiscoverSelection(hit, els.versionSelect, els.downloadBtn);
  }
}

async function renderDiscoverProjectVersions(projectId) {
  const els = discoverProjectModalEls();
  if (!els.versions || !els.versionsList) return;
  els.versionsList.innerHTML = '<div class="discover-empty">Loading versions…</div>';
  try {
    const versions = await fetchProjectVersions(projectId);
    if (discoverProjectModalCurrentId !== projectId) return;
    if (!versions || !versions.length) {
      els.versions.classList.add('hidden');
      return;
    }
    els.versions.classList.remove('hidden');
    els.versionsList.innerHTML = versions.slice(0, 25).map(v => {
      const primaryFile = (v.files && v.files.find(f => f.primary)) || (v.files && v.files[0]);
      const dateLabel = formatDiscoverRelativeDate(v.date_published);
      const loadersList = (v.loaders || []).map(l => loaderLabel(l) || l).join(', ');
      const mcList = (v.game_versions || []).slice(-4).join(', ');
      const changelogHtml = v.changelog && v.changelog.trim()
        ? `<div class="discover-version-changelog">${discoverMiniMarkdown(v.changelog)}</div>`
        : '';
      return `
        <div class="discover-version-entry">
          <div class="discover-version-entry-header">
            <span class="discover-version-entry-name">${discoverEscape(v.name && v.name !== v.version_number ? v.name : v.version_number)}</span>
            ${dateLabel ? `<span class="discover-version-entry-date">${discoverEscape(dateLabel)}</span>` : ''}
          </div>
          <div class="discover-version-entry-meta">
            ${mcList ? `<span>${discoverEscape(mcList)}</span>` : ''}
            ${loadersList ? `<span>${discoverEscape(loadersList)}</span>` : ''}
          </div>
          ${changelogHtml}
          ${primaryFile ? `<button type="button" class="discover-version-entry-dl" data-file-url="${discoverEscape(primaryFile.url)}" data-file-name="${discoverEscape(primaryFile.filename)}">${DISCOVER_ICONS.file}<span>${discoverEscape(primaryFile.filename)}</span></button>` : ''}
        </div>
      `;
    }).join('');

    els.versionsList.querySelectorAll('.discover-version-entry-dl').forEach(btn => {
      const fileLabel = btn.querySelector('span').textContent;
      btn.addEventListener('click', async () => {
        const target = currentDiscoverTargetInstance();
        if (!settings) settings = await api.getSettings();
        const directory = target ? (target.directory || settings.game_directory) : settings.game_directory;
        btn.disabled = true;
        btn.querySelector('span').textContent = 'Downloading…';
        const dlId = genDlId('discover-version-download');
        try {
          await trackedDiscoverDownload(directory, discoverProjectModalCurrentType || discoverState.type, btn.dataset.fileUrl, btn.dataset.fileName, dlId);
          showToast(`${btn.dataset.fileName} downloaded`, 'success');
          btn.innerHTML = `${DISCOVER_ICONS.check}<span>Downloaded</span>`;
          setTimeout(() => { btn.innerHTML = `${DISCOVER_ICONS.file}<span>${fileLabel}</span>`; btn.disabled = false; }, 1500);
        } catch (e) {
          showToast('Download failed: ' + e, 'error');
          btn.querySelector('span').textContent = fileLabel;
          btn.disabled = false;
        }
      });
    });
  } catch (e) {
    if (discoverProjectModalCurrentId !== projectId) return;
    els.versions.classList.remove('hidden');
    els.versionsList.innerHTML = `<div class="discover-empty">Couldn't load versions: ${discoverEscape(String(e))}</div>`;
  }
}

function initDiscoverProjectModal() {
  const overlay = document.getElementById('discover-project-overlay');
  if (!overlay) return;

  document.getElementById('btn-close-discover-project')?.addEventListener('click', closeDiscoverProjectModal);
  document.getElementById('btn-open-discover-project-browser')?.addEventListener('click', () => {
    if (!discoverProjectModalCurrentSlug || !discoverProjectModalCurrentType) return;
    openExternalLink(discoverProjectUrl(discoverProjectModalCurrentId, discoverProjectModalCurrentType, discoverProjectModalCurrentSlug));
  });
  overlay.addEventListener('click', (e) => {
    // While resizing, the cursor can end up past the panel's edge (over
    // the overlay itself) when the mouse is released — that fires a
    // click on the overlay right after mouseup, which would otherwise
    // be read as "clicked outside" and close the panel. Ignore it.
    if (discoverProjectModalResizing || discoverProjectModalJustResized) return;
    if (e.target === overlay) closeDiscoverProjectModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) closeDiscoverProjectModal();
  });

  // Event delegation: clicking anywhere on a Discover card (except its
  // interactive controls, which already have their own handlers) opens
  // the project page panel for that card's project.
  document.getElementById('discover-results')?.addEventListener('click', (e) => {
    if (e.target.closest('.discover-version-select, .discover-download-btn, .discover-card-menu-btn')) return;
    const card = e.target.closest('.discover-card');
    if (!card || !card._hit) return;
    openDiscoverProjectModal(card._hit);
  });

  initDiscoverProjectModalResize(overlay);
}

// ── Project Details panel — resizable width, persisted across restarts ──
const DISCOVER_PROJECT_WIDTH_KEY = 'discoverProjectModalWidth';
const DISCOVER_PROJECT_MIN_WIDTH = 360;
const DISCOVER_PROJECT_MAX_WIDTH = 1000;

function clampDiscoverProjectWidth(width) {
  const maxAllowed = Math.min(DISCOVER_PROJECT_MAX_WIDTH, window.innerWidth * 0.92);
  return Math.max(DISCOVER_PROJECT_MIN_WIDTH, Math.min(maxAllowed, width));
}

function applyDiscoverProjectWidth(modal, width) {
  modal.style.setProperty('--discover-project-width', clampDiscoverProjectWidth(width) + 'px');
}

// Tracked outside the function (rather than as a local closure var) so
// the overlay's own click-outside-to-close handler, set up earlier in
// initDiscoverProjectModal, can see it too.
let discoverProjectModalResizing = false;
let discoverProjectModalJustResized = false;

function initDiscoverProjectModalResize(overlay) {
  const modal = overlay.querySelector('.discover-project-modal');
  const handle = document.getElementById('discover-project-resize-handle');
  if (!modal || !handle) return;

  // Restore the last width the user left it at, if any.
  const saved = parseFloat(localStorage.getItem(DISCOVER_PROJECT_WIDTH_KEY));
  if (!Number.isNaN(saved) && saved > 0) {
    applyDiscoverProjectWidth(modal, saved);
  }

  let startX = 0;
  let startWidth = 0;

  handle.addEventListener('mousedown', (e) => {
    discoverProjectModalResizing = true;
    startX = e.clientX;
    startWidth = modal.getBoundingClientRect().width;
    modal.classList.add('is-resizing');
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!discoverProjectModalResizing) return;
    // Panel is anchored to the right edge, so dragging the left edge left
    // (negative delta) grows it and dragging right shrinks it.
    const newWidth = startWidth - (e.clientX - startX);
    applyDiscoverProjectWidth(modal, newWidth);
  });

  window.addEventListener('mouseup', () => {
    if (!discoverProjectModalResizing) return;
    discoverProjectModalResizing = false;
    modal.classList.remove('is-resizing');
    document.body.style.userSelect = '';
    const finalWidth = parseFloat(getComputedStyle(modal).width);
    if (!Number.isNaN(finalWidth)) {
      localStorage.setItem(DISCOVER_PROJECT_WIDTH_KEY, String(Math.round(finalWidth)));
    }
    // Swallow the click event that immediately follows this mouseup
    // (see the overlay click handler) so releasing the drag outside the
    // panel's edge can't be misread as "clicked outside, close it".
    discoverProjectModalJustResized = true;
    setTimeout(() => { discoverProjectModalJustResized = false; }, 0);
  });
}

function isDiscoverVersionCompatible(version, hit, target) {
  // Modpacks always install as a fresh, standalone instance with their own
  // Minecraft version and mod loader, so they are never constrained or
  // marked incompatible based on whatever target instance is currently selected.
  if (!hit || hit.project_type === 'modpack' || discoverState.type === 'modpack') {
    return true;
  }
  if (!target) return true;
  if (target.minecraft_version && version.game_versions && !version.game_versions.includes(target.minecraft_version)) {
    return false;
  }
  if (hit.project_type === 'mod') {
    const loader = (target.loader || 'vanilla').toLowerCase();
    if (loader !== 'vanilla') {
      const loaders = (version.loaders || []).map(l => l.toLowerCase());
      if (loaders.length && !loaders.includes(loader)) return false;
    }
  }
  return true;
}

// Shared by both the plain mod/resourcepack download path and the modpack
// install path below: makes sure a compatible version is selected, confirms
// with the user if they picked an incompatible one anyway, and hands back
// the chosen file's <option> (or null, after already toasting/resetting the
// button, if there's nothing usable to download).
async function resolveDiscoverDownloadOption(hit, versionSelect, downloadBtn, target) {
  if (!versionSelect._loaded || versionSelect.value === '__latest__') {
    if (downloadBtn) downloadBtn.disabled = true;
    const oldText = downloadBtn ? downloadBtn.textContent : '';
    if (downloadBtn) downloadBtn.textContent = 'Checking…';
    await populateVersionSelect(hit, versionSelect, downloadBtn);
    if (downloadBtn) downloadBtn.textContent = oldText;
  }

  const opt = versionSelect.selectedOptions[0];
  if (!opt || !opt.dataset.fileUrl) {
    showToast('No version available for download', 'error');
    if (downloadBtn) downloadBtn.disabled = false;
    return null;
  }

  if (opt.dataset.incompatible) {
    const targetLabel = target ? (target.name || target.version_id) : 'the targeted instance';
    const proceed = await showConfirmDialog({
      type: 'warning',
      title: 'Incompatible Version',
      message: `This version doesn't match ${targetLabel} and is marked as Incompatible. Download it anyway?`,
      confirmText: 'Download Anyway',
      isDanger: false,
    });
    if (!proceed) {
      if (downloadBtn) downloadBtn.disabled = false;
      return null;
    }
  }

  return opt;
}

async function downloadDiscoverSelection(hit, versionSelect, downloadBtn) {
  if (!settings) settings = await api.getSettings();
  const target = currentDiscoverTargetInstance();

  // Modpacks aren't dropped into an existing instance folder — they can be installed standalone
  if (hit.project_type !== 'modpack' && !target) {
    showToast('Please select an instance first to download content.', 'warning', 'No instance selected');
    return;
  }

  const directory = target ? (target.directory || settings.game_directory) : settings.game_directory;

  const opt = await resolveDiscoverDownloadOption(hit, versionSelect, downloadBtn, target);
  if (!opt) return;

  // If choosing a modpack, run modpack installer (which opens the Create New Instance modpack extractor)
  if (hit.project_type === 'modpack') {
    await installDiscoverModpack(hit, opt, downloadBtn, null);
    return;
  }

  if (downloadBtn) downloadBtn.disabled = true;
  const originalText = downloadBtn ? downloadBtn.textContent : 'Download';
  if (downloadBtn) downloadBtn.textContent = 'Downloading…';
  const dlId = genDlId('discover-download');
  if (dlWidgetGeneric) dlWidgetGeneric.begin(dlId, 'Downloading…', hit.title, { icon: 'mod', iconUrl: hit.icon_url });

  try {
    await trackedDiscoverDownload(directory, hit.project_type, opt.dataset.fileUrl, opt.dataset.fileName, dlId);
    showToast(`${hit.title} downloaded`, 'success');
    if (downloadBtn) downloadBtn.textContent = 'Downloaded ✓';
    if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, true, `${hit.title} downloaded`);
    setTimeout(() => {
      if (downloadBtn) {
        downloadBtn.textContent = originalText;
        downloadBtn.disabled = false;
      }
    }, 1500);
  } catch (e) {
    const cancelled = dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId);
    if (cancelled) {
      showToast('Download cancelled', 'info');
    } else {
      showToast('Download failed: ' + e, 'error');
      if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, false, `Failed: ${e}`);
    }
    if (downloadBtn) {
      downloadBtn.textContent = originalText;
      downloadBtn.disabled = false;
    }
  }
}

// One modpack job at a time, wherever it was started from: the backend's
// modpack-import-progress event is a single global channel.
// Name of the modpack being downloaded/extracted right now, or null.
let activeModpackJob = null;

// Returns true (and notifies) if another modpack job is already running.
function modpackBusy() {
  if (activeModpackJob === null) return false;
  showToast(`"${activeModpackJob}" is still being installed. Wait for it to finish before starting another modpack.`, 'warning', 'Modpack install in progress');
  return true;
}

// Installs a modpack straight from a Discover card: downloads the chosen
// file to a scratch path, then runs it through the exact same
// preview/import pipeline as a dragged-in .mrpack/.zip. `customDirectory`
// is null for a plain Download click (always a separate folder, named
// after the pack) or a path when triggered via the 3-dot menu's "Install
// in custom directory".
async function installDiscoverModpack(hit, opt, downloadBtn, customDirectory) {
  if (modpackBusy()) return;

  if (downloadBtn) downloadBtn.disabled = true;
  const originalText = downloadBtn ? downloadBtn.textContent : 'Install';
  if (downloadBtn) downloadBtn.textContent = 'Downloading…';

  activeModpackJob = hit.title || 'Modpack';
  const dlId = genDlId('discover-modpack-install');
  if (dlWidgetGeneric) {
    dlWidgetGeneric.begin(dlId, `Modpack: ${hit.title}`, 'Downloading…', {
      determinate: true,
      withStats: true,
      icon: 'mod',
      iconUrl: hit.icon_url,
    });
  }

  let unlisten = null;
  try {
    const tempPath = await api.discoverDownloadToTemp(opt.dataset.fileUrl, opt.dataset.fileName, dlId);

    if (downloadBtn) {
      downloadBtn.textContent = originalText;
      downloadBtn.disabled = false;
    }
    if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, true, `Downloaded ${hit.title}`);

    // Remember the modpack's own icon so the imported instance gets it.
    pendingModpackIcon = hit.icon_url ? { filePath: tempPath, url: hit.icon_url } : null;

    // Open the new Modpack Extractor (step 1c) in the Create Instance menu
    if (creatorApi && creatorApi.openModpackImportSection) {
      creatorApi.openModpackImportSection(tempPath);
      return;
    }

    // Fallback if creatorApi is somehow unavailable:
    if (downloadBtn) downloadBtn.textContent = 'Installing…';
    if (dlWidgetGeneric) dlWidgetGeneric.update(dlId, `Modpack: ${hit.title}`, 'Reading modpack…', 0, {});

    const preview = await api.previewModpack(tempPath);
    const zlibOk = await confirmZlibIfConflict(preview && preview.loader);
    if (!zlibOk) {
      showToast('Modpack installation cancelled', 'info');
      if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, false, 'Cancelled');
      return;
    }

    unlisten = await api.onModpackImportProgress((e) => {
      const p = e.payload || {};
      const pct = Math.max(0, Math.min(100, p.percent || 0));
      if (!dlWidgetGeneric) return;
      const activeFiles = p.active_files || [];
      const fileLabel = activeFiles.length === 0
        ? ''
        : activeFiles.length === 1
          ? activeFiles[0].name
          : `${activeFiles[0].name} +${activeFiles.length - 1} more`;
      dlWidgetGeneric.update(dlId, `Modpack: ${hit.title}`, p.message || p.stage || '', pct, {
        file: fileLabel,
        speed: p.speed_bps ? fmtSpeed(p.speed_bps) : '—',
        eta: p.eta_seconds != null ? fmtEta(p.eta_seconds) : '—',
        downloaded: p.downloaded_bytes ? fmtBytes(p.downloaded_bytes) : '—',
      });
      if (p.stage === 'downloading') {
        dlWidgetGeneric.reconcileActiveFiles(dlId, activeFiles);
      }
    });

    // Prioritize clean modpack title over raw release label (e.g. "[26.2] Performium v2.0.0-Release+1")
    let rawName = hit.title || (preview && preview.name) || 'Modpack';
    let cleanName = rawName.replace(/^\s*\[[^\]]+\]\s*/, '').trim();
    if (!cleanName) cleanName = hit.title || 'Modpack';

    const result = await api.importModpack(tempPath, cleanName, !!customDirectory, customDirectory || null);
    await applyPendingModpackIcon(tempPath, result);

    await refreshInstances();
    renderInstanceList();
    if (result && result.instance && result.instance.version_id) {
      selectInstance(result.instance.version_id);
    }

    let msg = `Installed "${cleanName}"`;
    if (result.failed_files && result.failed_files.length > 0) {
      msg += ` — ${result.failed_files.length} file(s) failed to download`;
    }
    if (result.unresolved_curseforge_mods) {
      msg += ` — ${result.unresolved_curseforge_mods} CurseForge mod(s) need to be added manually (via Discover)`;
    }
    showToast(msg, result.failed_files && result.failed_files.length > 0 ? 'warning' : 'success');
    if (downloadBtn) downloadBtn.textContent = 'Installed ✓';
    if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, true, msg);
    setTimeout(() => {
      if (downloadBtn) {
        downloadBtn.textContent = originalText;
        downloadBtn.disabled = false;
      }
    }, 1500);
  } catch (e) {
    const cancelled = dlWidgetGeneric && dlWidgetGeneric.isCancelled(dlId);
    if (cancelled) {
      showToast('Modpack installation cancelled', 'info');
      if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, false, 'Cancelled');
    } else {
      showToast('Failed to install modpack: ' + e, 'error');
      if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, false, `Failed: ${e}`);
    }
    if (downloadBtn) {
      downloadBtn.textContent = originalText;
      downloadBtn.disabled = false;
    }
  } finally {
    activeModpackJob = null;
    if (typeof unlisten === 'function') unlisten();
  }
}

async function populateDiscoverGameVersions() {
  const gvSelect = document.getElementById('discover-game-version-select');
  if (!gvSelect) return;
  if (!discoverTagCache.gameVersions) {
    try {
      discoverTagCache.gameVersions = await api.discoverGetGameVersions();
    } catch {
      discoverTagCache.gameVersions = [];
    }
  }
  gvSelect.innerHTML = '<option value="">All Versions</option>';
  discoverTagCache.gameVersions.forEach(v => {
    if (v.version_type === 'release' || !v.version_type) {
      const opt = document.createElement('option');
      opt.value = v.version;
      opt.textContent = v.version;
      if (discoverState.gameVersion === v.version) opt.selected = true;
      gvSelect.appendChild(opt);
    }
  });
}

async function populateDiscoverCategories() {
  const box = document.getElementById('discover-categories-list');
  if (!box) return;
  const type = discoverState.type;
  if (!discoverTagCache.categoriesByType[type]) {
    try {
      discoverTagCache.categoriesByType[type] = await api.discoverGetCategories(type);
    } catch {
      discoverTagCache.categoriesByType[type] = [];
    }
  }
  const cats = discoverTagCache.categoriesByType[type] || [];
  box.innerHTML = '';
  cats.forEach(c => {
    const label = document.createElement('label');
    label.className = 'discover-category-item';
    const checked = discoverState.categories.includes(c.name);
    label.innerHTML = `<input type="checkbox" value="${discoverEscape(c.name)}" ${checked ? 'checked' : ''}/> <span>${discoverEscape(c.name)}</span>`;
    label.querySelector('input').addEventListener('change', () => {
      discoverState.categories = Array.from(box.querySelectorAll('input[type="checkbox"]:checked')).map(i => i.value);
      discoverState.page = 1;
      performDiscoverSearch();
    });
    box.appendChild(label);
  });
}

async function populateDiscoverResolutions() {
  const resSelect = document.getElementById('discover-resolution-select');
  if (!resSelect) return;
  if (!discoverTagCache.resolutions) {
    try {
      discoverTagCache.resolutions = await api.discoverGetResolutions('resourcepack');
    } catch {
      discoverTagCache.resolutions = [];
    }
  }
  resSelect.innerHTML = '<option value="">Any Resolution</option>';
  (discoverTagCache.resolutions || []).forEach(r => {
    const opt = document.createElement('option');
    opt.value = r.name;
    opt.textContent = r.name;
    if (discoverState.resolution === r.name) opt.selected = true;
    resSelect.appendChild(opt);
  });
}

async function populateDiscoverPerformanceImpacts() {
  const perfSelect = document.getElementById('discover-performance-impact-select');
  if (!perfSelect) return;
  if (!discoverTagCache.performanceImpacts) {
    try {
      discoverTagCache.performanceImpacts = await api.discoverGetPerformanceImpacts('shader');
    } catch {
      discoverTagCache.performanceImpacts = [];
    }
  }
  perfSelect.innerHTML = '<option value="">Any Performance</option>';
  const impacts = (discoverTagCache.performanceImpacts && discoverTagCache.performanceImpacts.length > 0)
    ? discoverTagCache.performanceImpacts
    : [
        { name: 'potato' },
        { name: 'low' },
        { name: 'medium' },
        { name: 'high' },
        { name: 'extreme' }
      ];
  impacts.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.name.charAt(0).toUpperCase() + p.name.slice(1);
    if (discoverState.performanceImpact === p.name) opt.selected = true;
    perfSelect.appendChild(opt);
  });
}

async function populateDiscoverFeatures() {
  const box = document.getElementById('discover-features-list');
  if (!box) return;
  if (!discoverTagCache.features) {
    try {
      discoverTagCache.features = await api.discoverGetFeatures('shader');
    } catch {
      discoverTagCache.features = [];
    }
  }
  const feats = (discoverTagCache.features && discoverTagCache.features.length > 0)
    ? discoverTagCache.features
    : [
        { name: 'shadows' },
        { name: 'reflections' },
        { name: 'bloom' },
        { name: 'atmosphere' },
        { name: 'volumetric-clouds' },
        { name: 'ray-tracing' },
        { name: 'screen-space-reflections' },
        { name: 'motion-blur' },
        { name: 'depth-of-field' },
        { name: 'pbr' },
        { name: 'vanilla-plus' }
      ];
  box.innerHTML = '';
  feats.forEach(f => {
    const label = document.createElement('label');
    label.className = 'discover-category-item';
    const checked = discoverState.features.includes(f.name);
    label.innerHTML = `<input type="checkbox" value="${discoverEscape(f.name)}" ${checked ? 'checked' : ''}/> <span>${discoverEscape(f.name.replace(/-/g, ' '))}</span>`;
    label.querySelector('input').addEventListener('change', () => {
      discoverState.features = Array.from(box.querySelectorAll('input[type="checkbox"]:checked')).map(i => i.value);
      discoverState.page = 1;
      performDiscoverSearch();
    });
    box.appendChild(label);
  });
}

async function populateDiscoverLicenses() {
  const licSelect = document.getElementById('discover-license-select');
  if (!licSelect) return;
  if (!discoverTagCache.licenses) {
    try {
      discoverTagCache.licenses = await api.discoverGetLicenses();
    } catch {
      discoverTagCache.licenses = [];
    }
  }
  licSelect.innerHTML = '<option value="">Any License</option><option value="__opensource__">✦ Open Source Only</option>';
  (discoverTagCache.licenses || []).forEach(l => {
    const opt = document.createElement('option');
    opt.value = l.short;
    opt.textContent = l.name;
    if (!discoverState.openSourceOnly && discoverState.license === l.short) opt.selected = true;
    licSelect.appendChild(opt);
  });
  if (discoverState.openSourceOnly) {
    licSelect.value = '__opensource__';
  }
}

function updateDiscoverLoaderPillsUI() {
  document.querySelectorAll('#discover-loader-pills .discover-loader-pill').forEach(pill => {
    pill.classList.toggle('active', pill.dataset.loader === discoverState.loader);
  });
}

function updateDiscoverShaderLoaderPillsUI() {
  document.querySelectorAll('#discover-shader-loader-pills .discover-loader-pill').forEach(pill => {
    pill.classList.toggle('active', pill.dataset.loader === discoverState.shaderLoader);
  });
}

function updateDiscoverFiltersUI() {
  const isCf = discoverState.platform === 'curseforge';
  const isShader = discoverState.type === 'shader';
  const wantsLoader = discoverState.type === 'mod' || discoverState.type === 'modpack';

  const loaderSection = document.getElementById('filter-section-loader');
  const shaderLoaderSection = document.getElementById('filter-section-shader-loader');
  const perfSection = document.getElementById('filter-section-performance-impact');
  const featuresSection = document.getElementById('filter-section-features');
  const categorySection = document.getElementById('filter-section-category');
  const categoryLabel = document.getElementById('discover-category-label');
  const envSection = document.getElementById('filter-section-env');
  const resSection = document.getElementById('filter-section-resolution');
  const licenseSection = document.getElementById('filter-section-license');

  if (loaderSection) loaderSection.style.display = wantsLoader ? 'flex' : 'none';
  if (shaderLoaderSection) shaderLoaderSection.style.display = (!isCf && isShader) ? 'flex' : 'none';
  if (perfSection) perfSection.style.display = (!isCf && isShader) ? 'flex' : 'none';
  if (featuresSection) featuresSection.style.display = (!isCf && isShader) ? 'flex' : 'none';
  if (envSection) envSection.style.display = (!isCf && wantsLoader) ? 'flex' : 'none';
  if (resSection) resSection.style.display = (!isCf && discoverState.type === 'resourcepack') ? 'flex' : 'none';
  if (licenseSection) licenseSection.style.display = !isCf ? 'flex' : 'none';
  if (categorySection) categorySection.style.display = !isCf ? 'flex' : 'none';
  if (categoryLabel) categoryLabel.textContent = isShader ? 'Style & Categories' : 'Categories';

  // Synchronize inputs with current discoverState
  const qInput = document.getElementById('discover-query');
  if (qInput) {
    qInput.value = discoverState.query || '';
    qInput.placeholder = isCf ? 'Search CurseForge…' : 'Search Modrinth…';
    const st = document.getElementById('discover-search-status');
    if (st) {
      st.dataset.platform = isCf ? 'curseforge' : 'modrinth';
      if (st.dataset.state === 'idle') setDiscoverSearchStatus('idle', discoverIdleStatusText());
    }
  }
  const gvSelect = document.getElementById('discover-game-version-select');
  if (gvSelect) gvSelect.value = discoverState.gameVersion || '';
  const resSelect = document.getElementById('discover-resolution-select');
  if (resSelect) resSelect.value = discoverState.resolution || '';
  const perfSelect = document.getElementById('discover-performance-impact-select');
  if (perfSelect) perfSelect.value = discoverState.performanceImpact || '';
  const envSelect = document.getElementById('discover-environment-select');
  if (envSelect) envSelect.value = discoverState.environment || 'any';
  const licSelect = document.getElementById('discover-license-select');
  if (licSelect) {
    licSelect.value = discoverState.openSourceOnly ? '__opensource__' : (discoverState.license || '');
  }

  updateDiscoverLoaderPillsUI();
  updateDiscoverShaderLoaderPillsUI();
  if (!isCf) {
    populateDiscoverCategories();
    if (discoverState.type === 'resourcepack') populateDiscoverResolutions();
    if (isShader) {
      populateDiscoverPerformanceImpacts();
      populateDiscoverFeatures();
    }
  }
}

function initDiscover() {
  const queryInput = document.getElementById('discover-query');
  const searchBtn = document.getElementById('discover-search-btn');
  const targetSelect = document.getElementById('discover-target-instance');
  const gvSelect = document.getElementById('discover-game-version-select');
  const resSelect = document.getElementById('discover-resolution-select');
  const perfSelect = document.getElementById('discover-performance-impact-select');
  const envSelect = document.getElementById('discover-environment-select');
  const licSelect = document.getElementById('discover-license-select');
  const resetBtn = document.getElementById('discover-filters-reset');
  const prevBtn = document.getElementById('discover-prev-page');
  const nextBtn = document.getElementById('discover-next-page');

  const clearBtn = document.getElementById('discover-search-clear');
  let searchDebounce = null;
  let composing = false;

  const runSearch = () => {
    clearTimeout(searchDebounce);
    discoverState.query = (queryInput ? queryInput.value : '').trim();
    discoverState.page = 1;
    performDiscoverSearch();
  };
  const syncClear = () => {
    if (clearBtn && queryInput) clearBtn.classList.toggle('hidden', !queryInput.value);
  };

  if (searchBtn) searchBtn.addEventListener('click', runSearch);
  if (queryInput) {
    // Auto-search once the user pauses typing. Enter / Go still search
    // instantly, and an unchanged query never re-fires.
    queryInput.addEventListener('input', () => {
      syncClear();
      clearTimeout(searchDebounce);
      if (composing) { setDiscoverSearchStatus('typing', 'Waiting for you to stop typing'); return; }
      if (queryInput.value.trim() === (discoverState.query || '')) {
        setDiscoverSearchStatus(queryInput.value.trim() ? 'done' : 'idle', queryInput.value.trim() ? 'Up to date' : discoverIdleStatusText());
        return;
      }
      setDiscoverSearchStatus('typing', 'Waiting for you to stop typing');
      searchDebounce = setTimeout(() => {
        if (queryInput.value.trim() === (discoverState.query || '')) return;
        runSearch();
      }, 940);
    });
    queryInput.addEventListener('compositionstart', () => { composing = true; });
    queryInput.addEventListener('compositionend', () => {
      composing = false;
      queryInput.dispatchEvent(new Event('input'));
    });
    queryInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runSearch();
      else if (e.key === 'Escape' && queryInput.value) {
        queryInput.value = '';
        syncClear();
        runSearch();
      }
    });
    syncClear();
    setDiscoverSearchStatus('idle', discoverIdleStatusText());
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (!queryInput) return;
      queryInput.value = '';
      syncClear();
      queryInput.focus();
      if ((discoverState.query || '') !== '') runSearch();
      else setDiscoverSearchStatus('idle', discoverIdleStatusText());
    });
  }

  if (targetSelect) {
    targetSelect.addEventListener('change', (e) => {
      const val = e.target.value;
      discoverState.page = 1;
      if (val && val !== selectedInstanceId) {
        selectInstance(val);
      } else {
        const inst = val ? getInstances().find(i => i.version_id === val) : null;
        applyInstanceFiltersToDiscover(inst);
        performDiscoverSearch();
      }
    });
  }

  if (gvSelect) {
    gvSelect.addEventListener('change', (e) => {
      discoverState.gameVersion = e.target.value;
      discoverState.page = 1;
      performDiscoverSearch();
    });
  }

  if (resSelect) {
    resSelect.addEventListener('change', (e) => {
      discoverState.resolution = e.target.value;
      discoverState.page = 1;
      performDiscoverSearch();
    });
  }

  if (perfSelect) {
    perfSelect.addEventListener('change', (e) => {
      discoverState.performanceImpact = e.target.value;
      discoverState.page = 1;
      performDiscoverSearch();
    });
  }

  document.querySelectorAll('#discover-loader-pills .discover-loader-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      discoverState.loader = pill.dataset.loader;
      updateDiscoverLoaderPillsUI();
      discoverState.page = 1;
      performDiscoverSearch();
    });
  });

  document.querySelectorAll('#discover-shader-loader-pills .discover-loader-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      discoverState.shaderLoader = pill.dataset.loader;
      updateDiscoverShaderLoaderPillsUI();
      discoverState.page = 1;
      performDiscoverSearch();
    });
  });

  if (envSelect) {
    envSelect.addEventListener('change', (e) => {
      discoverState.environment = e.target.value;
      discoverState.page = 1;
      performDiscoverSearch();
    });
  }

  if (licSelect) {
    licSelect.addEventListener('change', (e) => {
      const val = e.target.value;
      if (val === '__opensource__') {
        discoverState.openSourceOnly = true;
        discoverState.license = '';
      } else {
        discoverState.openSourceOnly = false;
        discoverState.license = val;
      }
      discoverState.page = 1;
      performDiscoverSearch();
    });
  }

  // Sliding pill indicators for Discover: Source Platform & Content Type
  const sourceToggle = document.getElementById('discover-source-toggle');
  const sourceIndicator = document.getElementById('discover-source-indicator');
  const typeToggle = document.getElementById('discover-type-toggle');
  const typeIndicator = document.getElementById('discover-type-indicator');

  function updateDiscoverSourceIndicator(btn) {
    if (!btn || !sourceToggle || !sourceIndicator) return;
    const barRect = sourceToggle.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const x = btnRect.left - barRect.left;
    const w = btnRect.width;
    if (w > 0) {
      sourceIndicator.style.transform = `translate3d(${Math.round(x)}px, 0, 0)`;
      sourceIndicator.style.width = `${Math.round(w)}px`;
      const platform = btn.dataset.source || 'modrinth';
      sourceIndicator.classList.remove('platform-modrinth', 'platform-curseforge');
      sourceIndicator.classList.add(`platform-${platform}`);
      if (!sourceIndicator.classList.contains('ready')) {
        sourceIndicator.classList.add('ready');
      }
    }

    // Swap icons between active and inactive states
    document.querySelectorAll('.discover-source-btn').forEach(b => {
      const img = b.querySelector('.discover-source-icon');
      if (!img) return;
      const isAct = b === btn;
      const srcType = b.dataset.source;
      const targetSrc = srcType === 'curseforge'
        ? (isAct ? iconCurseforgeActive : iconCurseforge)
        : (isAct ? iconModrinthActive : iconModrinth);
      if (targetSrc && img.src !== targetSrc) {
        img.src = targetSrc;
      }
    });
  }

  function updateDiscoverTypeIndicator(btn) {
    if (!btn || !typeToggle || !typeIndicator) return;
    const barRect = typeToggle.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const x = btnRect.left - barRect.left;
    const w = btnRect.width;
    if (w > 0) {
      typeIndicator.style.transform = `translate3d(${Math.round(x)}px, 0, 0)`;
      typeIndicator.style.width = `${Math.round(w)}px`;
      const platform = discoverState.platform || 'modrinth';
      typeIndicator.classList.remove('platform-modrinth', 'platform-curseforge');
      typeIndicator.classList.add(`platform-${platform}`);
      if (!typeIndicator.classList.contains('ready')) {
        typeIndicator.classList.add('ready');
      }
    }
  }

  window.refreshDiscoverIndicators = function() {
    const worldBtn = document.getElementById('discover-type-world');
    if (worldBtn) {
      worldBtn.style.display = discoverState.platform === 'curseforge' ? '' : 'none';
    }
    const activeSource = document.querySelector('.discover-source-btn.active');
    if (activeSource) updateDiscoverSourceIndicator(activeSource);
    const activeType = document.querySelector('.discover-segment.active');
    if (activeType) updateDiscoverTypeIndicator(activeType);
  };

  // Pre-seed bundled Vite icons onto discover platform buttons immediately
  const modrinthIconEl = document.getElementById('discover-icon-modrinth');
  if (modrinthIconEl) {
    const isAct = modrinthIconEl.closest('.discover-source-btn')?.classList.contains('active');
    modrinthIconEl.src = isAct ? iconModrinthActive : iconModrinth;
  }
  const curseforgeIconEl = document.getElementById('discover-icon-curseforge');
  if (curseforgeIconEl) {
    const isAct = curseforgeIconEl.closest('.discover-source-btn')?.classList.contains('active');
    curseforgeIconEl.src = isAct ? iconCurseforgeActive : iconCurseforge;
  }

  // Initialize indicator positions
  requestAnimationFrame(() => {
    window.refreshDiscoverIndicators();
  });

  document.querySelectorAll('.discover-source-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('active')) return;
      const prevPlatform = discoverState.platform || 'modrinth';
      const nextPlatform = btn.dataset.source || 'modrinth';

      // Save current platform's query, type, and filters
      discoverState.platformFilters[prevPlatform] = {
        query: discoverState.query,
        type: discoverState.type,
        loader: discoverState.loader,
        shaderLoader: discoverState.shaderLoader,
        gameVersion: discoverState.gameVersion,
        categories: [...discoverState.categories],
        features: [...discoverState.features],
        performanceImpact: discoverState.performanceImpact,
        environment: discoverState.environment,
        resolution: discoverState.resolution,
        license: discoverState.license,
        openSourceOnly: discoverState.openSourceOnly,
        page: discoverState.page,
      };

      document.querySelectorAll('.discover-source-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      discoverState.platform = nextPlatform;
      updateDiscoverSourceIndicator(btn);

      // Restore saved state for nextPlatform if available, otherwise sensible defaults
      const saved = discoverState.platformFilters[nextPlatform];
      if (saved) {
        discoverState.query = saved.query || '';
        discoverState.type = saved.type || 'resourcepack';
        discoverState.loader = saved.loader || 'any';
        discoverState.shaderLoader = saved.shaderLoader || 'any';
        discoverState.gameVersion = saved.gameVersion || '';
        discoverState.categories = [...(saved.categories || [])];
        discoverState.features = [...(saved.features || [])];
        discoverState.performanceImpact = saved.performanceImpact || '';
        discoverState.environment = saved.environment || 'any';
        discoverState.resolution = saved.resolution || '';
        discoverState.license = saved.license || '';
        discoverState.openSourceOnly = !!saved.openSourceOnly;
        discoverState.page = saved.page || 1;
      } else {
        discoverState.query = '';
        discoverState.page = 1;
        discoverState.categories = [];
        discoverState.features = [];
        discoverState.performanceImpact = '';
        discoverState.resolution = '';
        discoverState.license = '';
        discoverState.openSourceOnly = false;
      }

      // Sync Worlds button visibility (CurseForge supports worlds/maps, Modrinth does not)
      const worldBtn = document.getElementById('discover-type-world');
      if (worldBtn) {
        worldBtn.style.display = nextPlatform === 'curseforge' ? '' : 'none';
      }
      if (nextPlatform !== 'curseforge' && discoverState.type === 'world') {
        discoverState.type = 'mod';
      }

      // Sync active content-type segment button in UI
      document.querySelectorAll('.discover-segment').forEach(b => {
        b.classList.toggle('active', b.dataset.type === discoverState.type);
      });
      requestAnimationFrame(() => {
        const activeType = document.querySelector('.discover-segment.active');
        if (activeType) updateDiscoverTypeIndicator(activeType);
      });

      updateDiscoverFiltersUI();
      performDiscoverSearch();
    });
  });

  document.querySelectorAll('.discover-segment').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.discover-segment').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      discoverState.type = btn.dataset.type;
      updateDiscoverTypeIndicator(btn);
      discoverState.page = 1;
      discoverState.categories = [];
      discoverState.features = [];
      discoverState.performanceImpact = '';
      discoverState.loader = 'any';
      discoverState.shaderLoader = 'any';
      discoverState.environment = 'any';
      discoverState.resolution = '';

      // Modpacks and Shaders do not carry over the target instance game version
      if (discoverState.type === 'modpack' || discoverState.type === 'shader') {
        discoverState.gameVersion = '';
      }

      updateDiscoverFiltersUI();
      applyInstanceFiltersToDiscover(currentDiscoverTargetInstance());
      performDiscoverSearch();
    });
  });

  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      discoverState.query = '';
      if (queryInput) queryInput.value = '';
      discoverState.gameVersion = '';
      if (gvSelect) gvSelect.value = '';
      discoverState.loader = 'any';
      discoverState.shaderLoader = 'any';
      updateDiscoverLoaderPillsUI();
      updateDiscoverShaderLoaderPillsUI();
      discoverState.categories = [];
      discoverState.features = [];
      discoverState.performanceImpact = '';
      document.querySelectorAll('#discover-categories-list input[type="checkbox"]').forEach(i => { i.checked = false; });
      document.querySelectorAll('#discover-features-list input[type="checkbox"]').forEach(i => { i.checked = false; });
      discoverState.resolution = '';
      if (resSelect) resSelect.value = '';
      if (perfSelect) perfSelect.value = '';
      discoverState.environment = 'any';
      if (envSelect) envSelect.value = 'any';
      discoverState.license = '';
      discoverState.openSourceOnly = false;
      if (licSelect) licSelect.value = '';
      discoverState.page = 1;
      performDiscoverSearch();
    });
  }

  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (discoverState.page > 1) {
        discoverState.page -= 1;
        performDiscoverSearch();
      }
    });
  }

  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      discoverState.page += 1;
      performDiscoverSearch();
    });
  }
}


// ══════════════════════════════════════════════════════════════════
// SETTINGS
// ══════════════════════════════════════════════════════════════════

// Color preset applied on load — dark is the only theme.
const THEME_PRESETS = {
  dark: {
    bg_color: '#121212',
    panel_bg_color: '#1b1b1b',
    text_color: '#e2e2ea',
    log_bg_color: '#0a0a0a',
    notification_bg_color: '#1b1b1b',
    header_bg_color: '#1b1b1b',
  },
};

const ACCENT_DEFAULT = '#B7B7B7';
const KNOWN_LEGACY_DEFAULT_ACCENTS = new Set(['#10b981', '#1a1a1a', '#b7b7b7']);

// One-time migration from the old single `accent_color` field (and the
// former per-theme accent_color_dark field) to the single accent field.
// Safe to call repeatedly — it's a no-op once the field exists.
function ensureAccentFields() {
  if (!settings) return;
  if (settings.accent_color === undefined) {
    const legacy = settings.accent_color_dark || settings.accent_color;
    const hadCustomAccent = legacy && !KNOWN_LEGACY_DEFAULT_ACCENTS.has(legacy.toLowerCase());
    settings.accent_color = hadCustomAccent ? legacy : ACCENT_DEFAULT;
  }
}

function currentAccentColor() {
  if (!settings) return ACCENT_DEFAULT;
  return settings.accent_color || ACCENT_DEFAULT;
}

const RECOMMENDED_ACCENT_COLORS = [
  { name: 'Silver (Default)', hex: '#B7B7B7' },
  { name: 'Pure White', hex: '#FFFFFF' },
  { name: 'Blue Diamond', hex: '#00D2FF' },
  { name: 'Azure Blue', hex: '#007FFF' },
  { name: 'Crimson Red', hex: '#DC143C' },
  { name: 'Gold Yellow', hex: '#FFD700' },
  { name: 'Ice Cyan', hex: '#38BDF8' },
  { name: 'Soft Mint', hex: '#34D399' },
  { name: 'Lavender', hex: '#A78BFA' },
  { name: 'Pastel Sakura', hex: '#F472B6' },
  { name: 'Pastel Peach', hex: '#FB923C' },
  { name: 'Butter Gold', hex: '#FDE047' },
  { name: 'Sky Blue', hex: '#60A5FA' },
  { name: 'Neon Emerald', hex: '#10B981' },
  { name: 'Sapphire', hex: '#3B82F6' },
  { name: 'Amethyst', hex: '#8B5CF6' },
  { name: 'Amber Glow', hex: '#F59E0B' },
  { name: 'Vibrant Teal', hex: '#14B8A6' },
  { name: 'Ruby Red', hex: '#EF4444' },
  { name: 'Coral Rose', hex: '#FB7185' },
];

const RECOMMENDED_BG_COLORS = [
  { name: 'Default Dark', hex: '#0A0A0F' },
  { name: 'Pitch Black (OLED)', hex: '#000000' },
  { name: 'Deep Slate', hex: '#0D1117' },
  { name: 'Tokyo Charcoal', hex: '#16161E' },
  { name: 'Midnight Purple', hex: '#120D1C' },
  { name: 'Deep Navy', hex: '#0B0F19' },
  { name: 'Deep Emerald', hex: '#0A140F' },
  { name: 'Warm Espresso', hex: '#140D0A' },
  { name: 'Abyss Blue', hex: '#0F172A' },
  { name: 'Catppuccin Mocha', hex: '#1E1E2E' },
  { name: 'Nord Dark', hex: '#2E3440' },
  { name: 'Muted Steel', hex: '#1F2937' },
  { name: 'Cyber Slate', hex: '#24283B' },
  { name: 'Warm Taupe', hex: '#262322' },
  { name: 'Cloud Light Slate', hex: '#334155' },
];

const THEME_PALETTES = [
  { id: 'blue-diamond', name: 'Blue Diamond', accent: '#00D2FF', bg: '#0B0F19', tag: 'Top Pick • Cyberpunk Electric' },
  { id: 'sakura-midnight', name: 'Sakura Midnight', accent: '#F472B6', bg: '#120D1C', tag: 'Top Pick • Midnight Pastel' },
  { id: 'royal-gold', name: 'Royal Gold', accent: '#FFD700', bg: '#0A0A0F', tag: 'Top Pick • Luxury Obsidian' },
  { id: 'azure-slate', name: 'Azure Slate', accent: '#007FFF', bg: '#0D1117', tag: 'Popular • Modern Blue' },
  { id: 'crimson-void', name: 'Crimson Void', accent: '#DC143C', bg: '#050508', tag: 'Popular • Intense Gaming' },
  { id: 'cyber-emerald', name: 'Cyber Emerald', accent: '#10B981', bg: '#0A140F', tag: 'Featured • Matrix Forest' },
  { id: 'ice-glacier', name: 'Ice Glacier', accent: '#38BDF8', bg: '#0F172A', tag: 'Featured • Crystal Frost' },
  { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', accent: '#CBA6F7', bg: '#1E1E2E', tag: 'Aesthetic • Pastel Slate' },
  { id: 'tokyo-neon', name: 'Tokyo Neon', accent: '#BB9AF7', bg: '#16161E', tag: 'Anime • Tokyo Charcoal' },
  { id: 'nord-frost', name: 'Nord Frost', accent: '#88C0D0', bg: '#2E3440', tag: 'Nordic • Arctic Minimal' },
  { id: 'warm-espresso', name: 'Warm Espresso', accent: '#FB923C', bg: '#140D0A', tag: 'Warm • Coffee Amber' },
  { id: 'pitch-oled', name: 'Pitch OLED', accent: '#FFFFFF', bg: '#000000', tag: 'True Black • High Contrast' },
  { id: 'zero-silver', name: 'Zero Silver', accent: '#B7B7B7', bg: '#0A0A0F', tag: 'Default • Metallic Sleek' },
  { id: 'soft-mint', name: 'Soft Mint', accent: '#34D399', bg: '#0A140F', tag: 'Fresh • Pastel Green' },
  { id: 'deep-amethyst', name: 'Deep Amethyst', accent: '#8B5CF6', bg: '#0F0A19', tag: 'Magic • Violet Glow' },
];

function isPaletteActive(palette) {
  if (!palette || !settings) return false;
  const curAccent = currentAccentColor().toUpperCase();
  const curBg = ((settings && settings.bg_color) || '#0A0A0F').toUpperCase();
  return curAccent === palette.accent.toUpperCase() && curBg === palette.bg.toUpperCase();
}

function applyThemePalette(palette, shouldPersist = true) {
  if (!palette) return;
  applyAccentColorLive(palette.accent);
  applyBgColorLive(palette.bg);
  applyThemeFromSettings();
  renderFullThemePalettes();
  if (shouldPersist) {
    saveSettingsNow();
  }
}

function renderPaletteSkeletonHtml(pal) {
  const hex = pal.accent;
  const bg = pal.bg;
  return `
    <div class="palette-ui-skeleton" style="background-color:${bg}; border-color:${hex}40;">
      <div class="skeleton-topbar">
        <div class="skeleton-traffic-lights">
          <div class="skeleton-traffic-dot" style="background-color:${hex};"></div>
          <div class="skeleton-traffic-dot" style="background-color:${hex}80;"></div>
        </div>
        <div class="skeleton-topbar-line" style="background-color:${hex}50;"></div>
      </div>
      <div class="skeleton-body">
        <div class="skeleton-sidebar">
          <div class="skeleton-nav-dot" style="background-color:${hex};"></div>
          <div class="skeleton-nav-dot" style="background-color:${hex}60;"></div>
          <div class="skeleton-nav-dot" style="background-color:${hex}30;"></div>
        </div>
        <div class="skeleton-content">
          <div class="skeleton-card-wireframe" style="background-color:${hex}15; border-color:${hex}35;">
            <div class="skeleton-mini-bar" style="background-color:${hex}70; width:10px;"></div>
            <div class="skeleton-hero-btn" style="background-color:${hex};"></div>
          </div>
          <div class="skeleton-sub-lines">
            <div class="skeleton-mini-bar" style="background-color:${hex}40;"></div>
            <div class="skeleton-mini-bar" style="background-color:${hex}25;"></div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderQuickThemePalettes() {
  const containers = [
    document.getElementById('quick-palettes-container'),
    document.getElementById('setup-quick-palettes-container'),
  ];
  const quickList = THEME_PALETTES.slice(0, 4);

  // Rebuilding these skeletons on every theme tick is wasteful — only redo
  // the DOM when the active palette (or the accent/bg it depends on) changed.
  const sig = quickList.map(pal => `${pal.name}:${isPaletteActive(pal) ? 1 : 0}`).join('|')
    + `|${currentAccentColor()}|${(settings && settings.bg_color) || ''}`;
  containers.forEach(container => {
    if (!container) return;
    if (container.dataset.sig === sig && container.childElementCount) return;
    container.dataset.sig = sig;
    container.innerHTML = '';
    quickList.forEach(pal => {
      const active = isPaletteActive(pal);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `quick-palette-plate ${active ? 'active' : ''}`;
      btn.title = `${pal.name} (${pal.tag})`;
      btn.innerHTML = `
        ${renderPaletteSkeletonHtml(pal)}
        <span class="quick-palette-name">${pal.name}</span>
      `;
      btn.onclick = () => applyThemePalette(pal, true);
      container.appendChild(btn);
    });
  });
}

function renderFullThemePalettes() {
  const grid = document.getElementById('full-palettes-grid');
  if (!grid) return;
  grid.innerHTML = '';

  THEME_PALETTES.forEach(pal => {
    const active = isPaletteActive(pal);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `full-palette-card ${active ? 'active' : ''}`;
    card.innerHTML = `
      ${renderPaletteSkeletonHtml(pal)}
      <div class="full-palette-info">
        <div class="full-palette-title">${pal.name}</div>
        <div class="full-palette-subtitle">${pal.tag}</div>
      </div>
      ${active ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>` : ''}
    `;
    card.onclick = () => {
      applyThemePalette(pal, true);
      renderFullThemePalettes();
    };
    grid.appendChild(card);
  });
}

function openThemePalettesModal() {
  const overlay = document.getElementById('theme-palettes-overlay');
  if (!overlay) return;
  renderFullThemePalettes();
  overlay.classList.remove('hidden');

  const close = () => overlay.classList.add('hidden');
  const closeBtn = document.getElementById('btn-close-palettes-modal');
  const doneBtn = document.getElementById('btn-done-palettes-modal');
  if (closeBtn) closeBtn.onclick = close;
  if (doneBtn) doneBtn.onclick = close;
}

// ── Notification looks UI ───────────────────────────────────────────
function updateNotifSliderOutputs() {
  const m = document.getElementById('setting-notif-max');
  const d = document.getElementById('setting-notif-duration');
  const om = document.getElementById('out-notif-max');
  const od = document.getElementById('out-notif-duration');
  if (m && om) om.textContent = m.value;
  if (d && od) od.textContent = d.value + 's';
}

function populateNotifStyleSelects() {
  ['setting-notif-style', 'setup-notif-style'].forEach(id => {
    const sel = document.getElementById(id);
    if (!sel || sel.dataset.populated === '1') return;
    sel.innerHTML = NOTIF_STYLES
      .map(st => `<option value="${st.name}">${st.name}${st.name === NOTIF_DEFAULT_STYLE ? ' (Default)' : ''}</option>`)
      .join('');
    sel.dataset.populated = '1';
  });
}

function renderNotifMiniHtml(st) {
  // Reuses the real toast classes so previews are faithful to the live look.
  const row = (type, icon, title, msg) => `
    <div class="toast toast-${type} ${st.cls}">
      <span class="toast-icon">${icon}</span>
      <div class="toast-content">
        <div class="toast-title">${title}</div>
        ${msg ? `<div class="toast-message">${msg}</div>` : ''}
      </div>
    </div>`;
  return `<div class="notif-mini-stage">
    ${row('success', '\u2714', 'Download complete', 'Fabric 1.21 is ready')}
    ${row('error', '\u2715', 'Launch failed', 'Java not found')}
  </div>`;
}

function currentNotifStyleName() {
  return normalizeNotifStyleName(settings && settings.notification_style);
}

function applyNotifStyle(name, announce = true) {
  const styleName = normalizeNotifStyleName(name);
  if (settings) settings.notification_style = styleName;
  ['setting-notif-style', 'setup-notif-style'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = styleName;
  });
  renderNotifPlates();
  renderNotifGallery();
  saveSettingsNow();
  if (announce) showToast(`Notifications will now look like this (${styleName}).`, 'success', 'Notification style changed');
}

// ── Interface transparency (panel opacity) ──
const UI_OPACITY_DEFAULT = 25;
function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function getUiOpacity() {
  return clampInt(settings && settings.ui_transparent_opacity, 15, 95, UI_OPACITY_DEFAULT);
}

function syncUiStyleSliders() {
  const op = document.getElementById('setting-ui-opacity');
  if (!op) return;
  op.value = getUiOpacity();
  document.getElementById('out-ui-opacity').textContent = op.value + '%';
}

const CORNER_PRESETS = {
  square: [0, 0],
  subtle: [6, 4],
  default: [12, 8],
  round: [20, 14],
};
function getCornerRadii() {
  const style = (settings && settings.corner_style) || 'default';
  if (style === 'custom') {
    const r = clampInt(settings.corner_custom_radius, 0, 32, 12);
    return [r, Math.round(r * 0.66)];
  }
  return CORNER_PRESETS[style] || CORNER_PRESETS.default;
}
function applyCorners() {
  if (!settings) return;
  const [r, rs] = getCornerRadii();
  const root = document.documentElement;
  root.style.setProperty('--radius', r + 'px');
  root.style.setProperty('--radius-sm', rs + 'px');
  root.style.setProperty('--rk', String(r / 12));
  try { localStorage.setItem('zl_corner', JSON.stringify([r, rs])); } catch (e) {}
}
function updateCornerSegIndicator(seg, animate = true) {
  if (!seg) return;
  let ind = seg.querySelector('.seg-indicator');
  if (!ind) {
    ind = document.createElement('div');
    ind.className = 'seg-indicator';
    seg.prepend(ind);
  }
  const activeBtn = seg.querySelector('.seg-btn.active');
  if (!activeBtn) {
    ind.classList.remove('ready');
    return;
  }
  const segRect = seg.getBoundingClientRect();
  const btnRect = activeBtn.getBoundingClientRect();
  if (segRect.width === 0 || btnRect.width === 0) return;
  const x = Math.round(btnRect.left - segRect.left);
  const w = Math.round(btnRect.width);
  if (!animate) {
    ind.style.transition = 'none';
  }
  ind.style.width = `${w}px`;
  ind.style.transform = `translate3d(${x}px, 0, 0)`;
  ind.classList.add('ready');
  if (!animate) {
    requestAnimationFrame(() => {
      ind.style.transition = '';
    });
  }
}

function syncCornerControls(animate = true) {
  const seg = document.getElementById('corner-style-seg');
  if (!seg || !settings) return;
  const style = settings.corner_style || 'default';
  seg.querySelectorAll('.seg-btn').forEach(b => {
    const on = b.dataset.corner === style;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  updateCornerSegIndicator(seg, animate);
  const wrap = document.getElementById('corner-custom-wrap');
  if (wrap) wrap.hidden = style !== 'custom';
  const slider = document.getElementById('setting-corner-radius');
  if (slider) slider.value = clampInt(settings.corner_custom_radius, 0, 32, 12);
  const out = document.getElementById('out-corner-radius');
  if (out && slider) out.textContent = slider.value + 'px';
}
let _cornerSaveTimer = null;
function initCornerControls() {
  const seg = document.getElementById('corner-style-seg');
  if (!seg || seg._bound) return;
  seg._bound = true;
  updateCornerSegIndicator(seg, false);
  seg.addEventListener('click', e => {
    const b = e.target.closest('.seg-btn');
    if (!b || !settings) return;
    settings.corner_style = b.dataset.corner;
    applyCorners();
    syncCornerControls(true);
    saveSettingsNow();
  });
  const slider = document.getElementById('setting-corner-radius');
  if (slider) {
    slider.addEventListener('input', () => {
      if (!settings) return;
      settings.corner_custom_radius = clampInt(slider.value, 0, 32, 12);
      document.getElementById('out-corner-radius').textContent = slider.value + 'px';
      applyCorners();
      clearTimeout(_cornerSaveTimer);
      _cornerSaveTimer = setTimeout(() => saveSettingsNow(), 250);
    });
  }
}

let _uiStyleSaveTimer = null;
function initUiStyleSliders() {
  const op = document.getElementById('setting-ui-opacity');
  const reset = document.getElementById('btn-reset-ui-style');
  if (!op || op._bound) return;
  op._bound = true;
  const commit = () => {
    clearTimeout(_uiStyleSaveTimer);
    _uiStyleSaveTimer = setTimeout(() => saveSettingsNow(), 250);
  };
  const resetAll = () => {
    if (!settings) return;
    settings.ui_transparent_opacity = UI_OPACITY_DEFAULT;
    syncUiStyleSliders();
    applyThemeFromSettings();
    saveSettingsNow();
  };
  op.addEventListener('input', () => {
    if (!settings) return;
    const v = clampInt(op.value, 15, 95, UI_OPACITY_DEFAULT);
    settings.ui_transparent_opacity = v;
    document.getElementById('out-ui-opacity').textContent = v + '%';
    applyThemeFromSettings();
    commit();
  });
  const resetOp = document.getElementById('btn-reset-ui-opacity');
  if (resetOp) resetOp.addEventListener('click', resetAll);
  if (reset) reset.addEventListener('click', resetAll);
}

function renderNotifAnimPicker() {
  const box = document.getElementById('notif-anim-chips');
  if (!box) return;
  const cur = currentNotifAnim().name;
  try { box.style.setProperty('--wz-on-accent', wzOnAccent(currentAccentColor())); } catch (_) {}
  box.innerHTML = NOTIF_ANIMS.map(a =>
    `<button type="button" class="notif-anim-chip${a.name === cur ? ' on' : ''}" role="radio" aria-checked="${a.name === cur}" data-anim="${a.name}" title="${a.desc}">${a.name}${a.name === NOTIF_ANIM_DEFAULT ? ' <small>Default</small>' : ''}</button>`
  ).join('');
  if (!box._bound) {
    box._bound = true;
    box.addEventListener('click', e => {
      const b = e.target.closest('.notif-anim-chip'); if (!b || !settings) return;
      settings.notification_animation = b.dataset.anim;
      applyNotifAnim();
      renderNotifAnimPicker();
      saveSettingsDebounced();
      showToast(`Notifications now use the ${b.dataset.anim} animation.`, 'info', 'Animation changed');
    });
  }
}

function renderNotifPlates() {
  const container = document.getElementById('quick-notif-container');
  if (!container) return;
  const active = currentNotifStyleName();
  container.innerHTML = '';
  NOTIF_STYLES.slice(0, 5).forEach(st => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `notif-plate ${st.name === active ? 'active' : ''}`;
    btn.title = `${st.name} (${st.tag})`;
    btn.innerHTML = `
      ${renderNotifMiniHtml(st)}
      <span class="notif-plate-name">${st.name}</span>`;
    btn.onclick = () => applyNotifStyle(st.name);
    container.appendChild(btn);
  });
}

function renderNotifGallery() {
  const grid = document.getElementById('full-notif-grid');
  if (!grid) return;
  const active = currentNotifStyleName();
  grid.innerHTML = '';
  NOTIF_STYLES.forEach(st => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `notif-plate ${st.name === active ? 'active' : ''}`;
    card.innerHTML = `
      ${renderNotifMiniHtml(st)}
      <div>
        <div class="notif-plate-name">${st.name}${st.name === active ? ' \u2713' : ''}</div>
        <div class="notif-plate-tag" style="margin-top:2px;">${st.tag}</div>
      </div>`;
    card.onclick = () => applyNotifStyle(st.name, false);
    grid.appendChild(card);
  });
}

function openNotifGallery() {
  const overlay = document.getElementById('notif-gallery-overlay');
  if (!overlay) return;
  renderNotifGallery();
  overlay.classList.remove('hidden');
  const close = () => overlay.classList.add('hidden');
  const closeBtn = document.getElementById('btn-close-notif-gallery');
  const doneBtn = document.getElementById('btn-done-notif-gallery');
  if (closeBtn) closeBtn.onclick = close;
  if (doneBtn) doneBtn.onclick = close;
}

function fireTestNotifications() {
  showToast('Everything finished successfully.', 'success', 'Success');
  showToast('Something went wrong while launching.', 'error', 'Error');
  showToast('Java 8 is outdated for this version.', 'warning', 'Warning');
  showToast('A new launcher version is available.', 'info', 'Info');
}

function getRecentColors(type) {
  const key = type === 'bg' ? 'zero_recent_bg_colors' : 'zero_recent_accent_colors';
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return [];
}

function addRecentColor(type, hex) {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return;
  const key = type === 'bg' ? 'zero_recent_bg_colors' : 'zero_recent_accent_colors';
  const norm = hex.toUpperCase();
  let list = getRecentColors(type).filter(c => c.toUpperCase() !== norm);
  list.unshift(norm);
  if (list.length > 10) list = list.slice(0, 10);
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch (_) {}
}

function hexToRgbValues(hex) {
  let c = (hex || '').replace('#', '');
  if (c.length === 3) c = c.split('').map(x => x + x).join('');
  if (c.length !== 6) return [183, 183, 183];
  const num = parseInt(c, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return '#' + [clamp(r), clamp(g), clamp(b)].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function openCustomColorPicker({ title, initialColor, type = 'accent', onApply, onLiveChange }) {
  const overlay = document.getElementById('custom-color-picker-overlay');
  if (!overlay) return;

  const titleEl = document.getElementById('custom-color-picker-title');
  const chipEl = document.getElementById('custom-color-live-chip');
  const nativeInp = document.getElementById('custom-color-native-input');
  const hexInp = document.getElementById('custom-color-hex-input');
  const rInp = document.getElementById('custom-color-r-input');
  const gInp = document.getElementById('custom-color-g-input');
  const bInp = document.getElementById('custom-color-b-input');
  const recGrid = document.getElementById('custom-color-recommended-grid');
  const recSec = document.getElementById('custom-color-recent-section');
  const recList = document.getElementById('custom-color-recent-grid');
  const applyBtn = document.getElementById('btn-color-picker-apply');
  const cancelBtn = document.getElementById('btn-color-picker-cancel');
  const closeBtn = document.getElementById('btn-close-color-picker');

  let currentColor = (initialColor || (type === 'bg' ? '#0A0A0F' : '#B7B7B7')).toUpperCase();
  if (!currentColor.startsWith('#')) currentColor = '#' + currentColor;

  if (titleEl) {
    titleEl.innerHTML = `
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--accent);">
        <path d="M12 3C7.03 3 3 6.58 3 11c0 2.76 2.24 4 4 4h1.5a1.5 1.5 0 0 1 1.5 1.5c0 .55-.22 1-.5 1.4-.3.42-.5.9-.5 1.35 0 1.5 1.5 2.75 3 2.75 5 0 9-4.03 9-9s-4.03-9-9-9Z"/>
      </svg>
      ${title || 'Color Picker'}
    `;
  }

  const syncUI = (hex, skipInputs = false) => {
    currentColor = hex.toUpperCase();
    if (chipEl) chipEl.style.backgroundColor = currentColor;
    if (nativeInp && nativeInp.value.toUpperCase() !== currentColor) {
      try { nativeInp.value = currentColor; } catch (_) {}
    }
    if (!skipInputs) {
      if (hexInp) hexInp.value = currentColor;
      const [r, g, b] = hexToRgbValues(currentColor);
      if (rInp) rInp.value = r;
      if (gInp) gInp.value = g;
      if (bInp) bInp.value = b;
    }
    overlay.querySelectorAll('.color-swatch-item').forEach(swatch => {
      swatch.classList.toggle('active', (swatch.dataset.hex || '').toUpperCase() === currentColor);
    });
    if (typeof onLiveChange === 'function') {
      onLiveChange(currentColor);
    }
  };

  // Render recommended swatches
  const recPalette = type === 'bg' ? RECOMMENDED_BG_COLORS : RECOMMENDED_ACCENT_COLORS;
  if (recGrid) {
    recGrid.innerHTML = '';
    recPalette.forEach(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `color-swatch-item ${item.hex.toUpperCase() === currentColor ? 'active' : ''}`;
      btn.style.backgroundColor = item.hex;
      btn.title = `${item.name} (${item.hex})`;
      btn.dataset.hex = item.hex;
      btn.onclick = () => syncUI(item.hex);
      recGrid.appendChild(btn);
    });
  }

  // Render recent colors
  const recent = getRecentColors(type);
  if (recList && recSec) {
    recList.innerHTML = '';
    if (recent.length > 0) {
      recSec.style.display = '';
      recent.forEach(hex => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `color-swatch-item ${hex.toUpperCase() === currentColor ? 'active' : ''}`;
        btn.style.backgroundColor = hex;
        btn.title = hex;
        btn.dataset.hex = hex;
        btn.onclick = () => syncUI(hex);
        recList.appendChild(btn);
      });
    } else {
      recSec.style.display = 'none';
    }
  }

  syncUI(currentColor);

  nativeInp.oninput = (e) => syncUI(e.target.value);
  hexInp.oninput = () => {
    let val = hexInp.value.trim();
    if (!val.startsWith('#')) val = '#' + val;
    if (/^#[0-9a-f]{6}$/i.test(val)) {
      syncUI(val, true);
      const [r, g, b] = hexToRgbValues(val);
      if (rInp) rInp.value = r;
      if (gInp) gInp.value = g;
      if (bInp) bInp.value = b;
    }
  };

  const onRgbInput = () => {
    const r = parseInt(rInp.value) || 0;
    const g = parseInt(gInp.value) || 0;
    const b = parseInt(bInp.value) || 0;
    const hex = rgbToHex(r, g, b);
    if (hexInp) hexInp.value = hex;
    syncUI(hex, true);
  };
  if (rInp) rInp.oninput = onRgbInput;
  if (gInp) gInp.oninput = onRgbInput;
  if (bInp) bInp.oninput = onRgbInput;

  const close = () => {
    overlay.classList.add('hidden');
  };

  const handleCancel = () => {
    if (typeof onLiveChange === 'function') {
      onLiveChange(initialColor);
    }
    close();
  };

  const handleApply = () => {
    addRecentColor(type, currentColor);
    if (typeof onApply === 'function') {
      onApply(currentColor);
    }
    close();
  };

  if (closeBtn) closeBtn.onclick = handleCancel;
  if (cancelBtn) cancelBtn.onclick = handleCancel;
  if (applyBtn) applyBtn.onclick = handleApply;

  overlay.classList.remove('hidden');
}

let _accentTransitionAnimId = null;
let _bgTransitionAnimId = null;

function applyAccentColorLive(hex, immediate = false) {
  if (!hex) return;
  if (settings) settings.accent_color = hex;
  const root = document.documentElement;

  if (immediate || (document.documentElement && document.documentElement.classList.contains('no-ui-animations'))) {
    if (_accentTransitionAnimId) cancelAnimationFrame(_accentTransitionAnimId);
    root.style.setProperty('--accent', hex);
    root.style.setProperty('--accent-dim', hexToRgba(hex, 0.15));
    root.style.setProperty('--accent-glow', hexToRgba(hex, 0.35));
    if (typeof BG !== 'undefined' && BG._staticKey) {
      BG._staticKey = '';
      BG.requestRedraw();
    }
    return;
  }

  const currentComputed = getComputedStyle(root).getPropertyValue('--accent').trim() || hex;
  const startRgb = hexToRgbValues(currentComputed);
  const endRgb = hexToRgbValues(hex);

  if (_accentTransitionAnimId) cancelAnimationFrame(_accentTransitionAnimId);

  const duration = 320;
  const startTime = performance.now();

  function step(now) {
    const elapsed = now - startTime;
    const progress = Math.min(1, elapsed / duration);
    // Smooth ease-out cubic
    const ease = 1 - Math.pow(1 - progress, 3);

    const r = Math.round(startRgb[0] + (endRgb[0] - startRgb[0]) * ease);
    const g = Math.round(startRgb[1] + (endRgb[1] - startRgb[1]) * ease);
    const b = Math.round(startRgb[2] + (endRgb[2] - startRgb[2]) * ease);
    const currentHex = rgbToHex(r, g, b);

    root.style.setProperty('--accent', currentHex);
    root.style.setProperty('--accent-dim', hexToRgba(currentHex, 0.15));
    root.style.setProperty('--accent-glow', hexToRgba(currentHex, 0.35));

    if (progress < 1) {
      _accentTransitionAnimId = requestAnimationFrame(step);
    } else {
      _accentTransitionAnimId = null;
      root.style.setProperty('--accent', hex);
      root.style.setProperty('--accent-dim', hexToRgba(hex, 0.15));
      root.style.setProperty('--accent-glow', hexToRgba(hex, 0.35));
      if (typeof BG !== 'undefined' && BG._staticKey) {
        BG._staticKey = '';
        BG.requestRedraw();
      }
    }
  }

  _accentTransitionAnimId = requestAnimationFrame(step);
}

function applyBgColorLive(hex, immediate = false) {
  if (!hex) return;
  if (settings) settings.bg_color = hex;
  const root = document.documentElement;

  if (immediate || (document.documentElement && document.documentElement.classList.contains('no-ui-animations'))) {
    if (_bgTransitionAnimId) cancelAnimationFrame(_bgTransitionAnimId);
    root.style.setProperty('--bg', hex);
    root.style.setProperty('--bg-darker', darkenColor(hex, 0.4));
    if (typeof BG !== 'undefined' && BG._staticKey) {
      BG._staticKey = '';
      BG.requestRedraw();
    }
    return;
  }

  const currentComputed = getComputedStyle(root).getPropertyValue('--bg').trim() || hex;
  const startRgb = hexToRgbValues(currentComputed);
  const endRgb = hexToRgbValues(hex);

  if (_bgTransitionAnimId) cancelAnimationFrame(_bgTransitionAnimId);

  const duration = 320;
  const startTime = performance.now();

  function step(now) {
    const elapsed = now - startTime;
    const progress = Math.min(1, elapsed / duration);
    // Smooth ease-out cubic
    const ease = 1 - Math.pow(1 - progress, 3);

    const r = Math.round(startRgb[0] + (endRgb[0] - startRgb[0]) * ease);
    const g = Math.round(startRgb[1] + (endRgb[1] - startRgb[1]) * ease);
    const b = Math.round(startRgb[2] + (endRgb[2] - startRgb[2]) * ease);
    const currentHex = rgbToHex(r, g, b);

    root.style.setProperty('--bg', currentHex);
    root.style.setProperty('--bg-darker', darkenColor(currentHex, 0.4));

    if (progress < 1) {
      _bgTransitionAnimId = requestAnimationFrame(step);
    } else {
      _bgTransitionAnimId = null;
      root.style.setProperty('--bg', hex);
      root.style.setProperty('--bg-darker', darkenColor(hex, 0.4));
      if (typeof BG !== 'undefined' && BG._staticKey) {
        BG._staticKey = '';
        BG.requestRedraw();
      }
    }
  }

  _bgTransitionAnimId = requestAnimationFrame(step);
}

async function loadSettings() {
  try {
    // Only fetch from backend if we haven't loaded yet
    if (!settings) {
      settings = await api.getSettings();
    }
    populateSettingsUI();
  } catch (e) { showToast('Failed to load settings', 'error'); }
}

function populateSettingsUI() {
  if (!settings) return;

  ensureAccentFields();

  populateNotifStyleSelects();
  const notifMaxEl = document.getElementById('setting-notif-max');
  const notifDurEl = document.getElementById('setting-notif-duration');
  if (notifMaxEl) notifMaxEl.value = settings.notification_max ?? 5;
  if (notifDurEl) notifDurEl.value = settings.notification_duration ?? 5;
  updateNotifSliderOutputs();
  renderNotifPlates();
  renderNotifAnimPicker();

  // Background & Animation
  document.getElementById('setting-bg-style').value = settings.background_style || 'Default';
  renderBgStylePicker();
  document.getElementById('setting-bg-anim-style').value = settings.background_animation_style || 'Build Plate';
  renderBgAnimPicker();
  document.getElementById('setting-bg-anim-speed').value = settings.background_animation_speed || 1.0;
  document.getElementById('setting-bg-anim-fps').value = settings.background_animation_fps || 60;
  document.getElementById('setting-transparency').checked = settings.enable_transparency !== false;
  const panelTintEl = document.getElementById('setting-panel-tint');
  if (panelTintEl) panelTintEl.checked = settings.enable_panel_tint !== false;
  initUiStyleSliders();
  syncUiStyleSliders();
  initCornerControls();
  syncCornerControls();
  document.getElementById('setting-ui-animations-enable').checked = settings.enable_ui_animations !== false;
  document.getElementById('setting-tab-animation').value = TAB_ANIM_NAMES.includes(settings.tab_animation) ? settings.tab_animation : 'swipe';
  renderTabAnimPicker();

  // Background Image
  document.getElementById('setting-use-bg-image').checked = !!settings.use_background_image;
  document.getElementById('setting-bg-image-path').value = settings.background_image_path || '';
  document.getElementById('setting-bg-image-fit').value = settings.background_image_fit || 'Cover';
  document.getElementById('setting-bg-image-dim').value = settings.background_image_dim ?? 35;
  document.getElementById('setting-bg-image-brightness').value = settings.background_image_brightness ?? 100;
  document.getElementById('setting-bg-image-tint').checked = !!settings.background_image_tint;
  document.getElementById('setting-bg-image-vignette').checked = settings.background_image_vignette !== false;
  updateBackgroundImagePreview(settings.background_image_path || '');

  // Font
  document.getElementById('setting-font-family').value = settings.font_family || 'Noto Sans';

  // Behavior
  document.getElementById('setting-close-on-launch').checked = !!settings.close_after_launch;
  document.getElementById('setting-smart-close-on-launch').checked = settings.smart_close_on_launch !== false;
  document.getElementById('setting-minimize-on-launch').checked = !!settings.minimize_on_launch;
  document.getElementById('setting-on-game-close').value = settings.on_game_close || 'show';
  document.getElementById('setting-system-tray').checked = settings.enable_system_tray !== false;
  document.getElementById('setting-on-launcher-close').value = settings.on_launcher_close || 'tray';
  document.getElementById('setting-always-hide-to-tray').checked = !!settings.always_hide_to_tray;
  updateWindowBehaviorRowVisibility();
  updateSmartCloseRowEnabled();
  document.getElementById('setting-mod-updates-startup').checked = settings.check_mod_updates_on_startup !== false;
  const clickSoundsEl = document.getElementById('setting-click-sounds');
  if (clickSoundsEl) clickSoundsEl.checked = settings.sound_effects_enabled !== false;
  document.getElementById('setting-confirm-destructive').checked = settings.confirm_destructive_actions !== false;
  const autoApplyFiltersEl = document.getElementById('setting-auto-apply-instance-filters');
  if (autoApplyFiltersEl) autoApplyFiltersEl.checked = settings.auto_apply_instance_filters_in_discover !== false;
  const notifyAutoUpdatesEl = document.getElementById('setting-notify-auto-mod-updates');
  if (notifyAutoUpdatesEl) notifyAutoUpdatesEl.checked = settings.notify_on_auto_mod_updates !== false;
  const autoCheckLauncherUpdatesEl = document.getElementById('setting-auto-check-launcher-updates');
  if (autoCheckLauncherUpdatesEl) autoCheckLauncherUpdatesEl.checked = settings.auto_check_launcher_updates === true;

  // Performance & Java
  const elHwAccel = document.getElementById('setting-hardware-acceleration');
  if (elHwAccel) elHwAccel.checked = settings.enable_hardware_acceleration !== false;

  const elGameDir = document.getElementById('setting-game-dir');
  if (elGameDir) {
    elGameDir.value = settings.game_directory || '';
    // Blank = use the platform default (~/.minecraft on Linux,
    // %appdata%/.minecraft on Windows) - show it as a placeholder so it's
    // clear what's actually in effect without pre-filling the field.
    api.getDefaultMcDir().then(dir => {
      if (dir) elGameDir.placeholder = `Default (${dir})`;
    }).catch(() => {});
  }
  const elMinRam = document.getElementById('setting-min-ram');
  if (elMinRam) elMinRam.value = settings.min_ram_mb || 512;
  const elMaxRam = document.getElementById('setting-max-ram');
  if (elMaxRam) elMaxRam.value = settings.max_ram_mb || 4096;
  invoke('get_recommended_ram').then(([recMin, recMax, total]) => {
    if (elMaxRam) elMaxRam.placeholder = `Recommended: ${recMax}` + (total ? ` (of ${total} MB)` : '');
    if (elMinRam) elMinRam.placeholder = `Recommended: ${recMin}`;
  }).catch(() => {});
  populateJavaDropdown(settings.java_path || '');
  const elJvmArgs = document.getElementById('setting-jvm-args');
  if (elJvmArgs) elJvmArgs.value = settings.jvm_args || '';

  // Concurrent downloads
  const elDlThreadsAuto = document.getElementById('setting-download-threads-auto');
  const elDlThreads = document.getElementById('setting-download-threads');
  const elDlThreadsValue = document.getElementById('download-threads-value');
  const elDlThreadsWrap = document.getElementById('download-threads-manual-wrap');
  if (elDlThreadsAuto) elDlThreadsAuto.checked = settings.download_threads_auto !== false;
  if (elDlThreads) elDlThreads.value = settings.download_threads || 3;
  if (elDlThreadsValue) elDlThreadsValue.textContent = String(settings.download_threads || 3);
  if (elDlThreadsWrap) elDlThreadsWrap.style.opacity = (settings.download_threads_auto !== false) ? '0.5' : '1';
  if (elDlThreadsWrap) elDlThreadsWrap.style.pointerEvents = (settings.download_threads_auto !== false) ? 'none' : 'auto';

  // Discord RPC
  document.getElementById('setting-enable-discord-rpc').checked = settings.enable_discord_rpc !== false;
  document.getElementById('setting-rpc-show-in-launcher').checked = settings.rpc_show_in_launcher !== false;
  document.getElementById('setting-rpc-show-instance').checked = settings.rpc_show_instance_name !== false;
  document.getElementById('setting-rpc-show-version').checked = settings.rpc_show_minecraft_version !== false;
  document.getElementById('setting-rpc-show-server-ip').checked = !!settings.rpc_show_server_ip;
  document.getElementById('setting-rpc-show-game-state').checked = !!settings.rpc_show_game_state;
  document.getElementById('setting-rpc-custom-state').value = settings.rpc_custom_state_text || 'In Zero Launcher';

  const appIdSel = document.getElementById('setting-rpc-app-id');
  const customAppIdInp = document.getElementById('setting-rpc-custom-appid');
  const customAppIdWrap = document.getElementById('rpc-custom-appid-wrap');
  const currentAppId = settings.rpc_app_id || '1131048770109460500';
  const knownAppIds = ['1528905372625146066', '1131048770109460500', '1528907493265375382'];

  if (appIdSel) {
    if (knownAppIds.includes(currentAppId)) {
      appIdSel.value = currentAppId;
      if (customAppIdWrap) customAppIdWrap.classList.add('hidden');
    } else {
      appIdSel.value = 'custom';
      if (customAppIdInp) customAppIdInp.value = currentAppId;
      if (customAppIdWrap) customAppIdWrap.classList.remove('hidden');
    }
  }

  document.getElementById('setting-rpc-show-launcher-activity').checked = settings.rpc_show_launcher_activity !== false;
  document.getElementById('setting-rpc-tab-instances').checked = settings.rpc_tab_instances !== false;
  document.getElementById('setting-rpc-tab-mods').checked = settings.rpc_tab_mods !== false;
  document.getElementById('setting-rpc-tab-settings').checked = settings.rpc_tab_settings !== false;
  document.getElementById('setting-rpc-tab-logs').checked = settings.rpc_tab_logs !== false;

  document.getElementById('setting-rpc-state-launching').checked = settings.rpc_state_launching !== false;
  document.getElementById('setting-rpc-state-main-menu').checked = settings.rpc_state_main_menu !== false;
  document.getElementById('setting-rpc-state-singleplayer').checked = settings.rpc_state_singleplayer !== false;
  document.getElementById('setting-rpc-state-multiplayer').checked = settings.rpc_state_multiplayer !== false;

  // Privacy & Developer
  document.getElementById('setting-redact-tokens').checked = settings.redact_tokens !== false;
  const redactPathsChk = document.getElementById('setting-redact-paths');
  if (redactPathsChk) redactPathsChk.checked = settings.redact_paths !== false;
  const redactUserPathsChk = document.getElementById('setting-redact-user-paths');
  if (redactUserPathsChk) redactUserPathsChk.checked = settings.redact_user_paths !== false;
  const hideLaunchCmdChk = document.getElementById('setting-hide-launch-command');
  if (hideLaunchCmdChk) hideLaunchCmdChk.checked = settings.hide_launch_command !== false;
  document.getElementById('setting-debug-mode').checked = !!settings.debug_mode;
  const crashRepChk = document.getElementById('setting-crash-report-enabled');
  if (crashRepChk) crashRepChk.checked = settings.crash_report_enabled !== false;
  const crashHookInp = document.getElementById('setting-crash-webhook-url');
  if (crashHookInp) crashHookInp.value = settings.crash_webhook_url || '';
  const uiWatchdogChk = document.getElementById('setting-ui-watchdog');
  if (uiWatchdogChk) uiWatchdogChk.checked = settings.ui_watchdog_enabled !== false;
  const crashAnalysisChk = document.getElementById('setting-crash-analysis');
  if (crashAnalysisChk) crashAnalysisChk.checked = !!settings.enable_crash_analysis;
  const autoOpenConsoleChk = document.getElementById('setting-auto-open-console');
  if (autoOpenConsoleChk) autoOpenConsoleChk.checked = !!settings.auto_open_console_on_launch;
  const openLogWhenCrashChk = document.getElementById('setting-open-log-when-crash');
  if (openLogWhenCrashChk) openLogWhenCrashChk.checked = !!settings.open_log_when_crash;

  // Network
  const networkModeSelect = document.getElementById('setting-network-mode');
  if (networkModeSelect) networkModeSelect.value = settings.network_mode || 'automatic';

  const modrinthTokenInp = document.getElementById('setting-modrinth-api-token');
  if (modrinthTokenInp) modrinthTokenInp.value = settings.modrinth_api_token || '';
  const curseforgeKeyInp = document.getElementById('setting-curseforge-api-key');
  if (curseforgeKeyInp) curseforgeKeyInp.value = settings.curseforge_api_key || '';
  const elybyIdInp = document.getElementById('setting-elyby-client-id');
  if (elybyIdInp) elybyIdInp.value = settings.elyby_client_id || '';
  const elybySecretInp = document.getElementById('setting-elyby-client-secret');
  if (elybySecretInp) elybySecretInp.value = settings.elyby_client_secret || '';
  const azureIdInp = document.getElementById('setting-azure-client-id');
  if (azureIdInp) azureIdInp.value = settings.azure_client_id || '';

  applyThemeFromSettings();
  applyUsernamePrivacy();

  const settingsModal = document.getElementById('settings-modal-overlay');
  if (settingsModal) enableCardCulling(settingsModal, '.glass-card');
}

// ── Apply all appearance settings to CSS custom properties & DOM overlays ──
function applyThemeFromSettings() {
  if (!settings) return;
  const root = document.documentElement;
  applyCorners();

  const preset = THEME_PRESETS.dark;

  // Colors — these fields have no picker UI anywhere in the app, so the
  // backend always serializes them at their defaults. Using
  // `settings.X || preset.X` meant `settings.X` was never falsy and the
  // preset never actually won, so always derive from the preset until
  // per-field pickers exist.
  ensureAccentFields();
  const accent = currentAccentColor();
  const baseBg = (settings && settings.bg_color) || preset.bg_color || '#0a0a0f';
  if (!_accentTransitionAnimId) {
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-dim', hexToRgba(accent, 0.15));
    root.style.setProperty('--accent-glow', hexToRgba(accent, 0.35));
  }
  if (!_bgTransitionAnimId) {
    root.style.setProperty('--bg', baseBg);
    root.style.setProperty('--bg-darker', darkenColor(baseBg, 0.4));
  }

  // Sync previews & editable HEX inputs in Settings
  const accentPrev = document.getElementById('setting-accent-preview');
  const accentHexInput = document.getElementById('setting-accent-hex-input');
  if (accentPrev) accentPrev.style.backgroundColor = accent;
  if (accentHexInput && document.activeElement !== accentHexInput) accentHexInput.value = accent.toUpperCase();

  const bgPrev = document.getElementById('setting-bg-color-preview');
  const bgHexInput = document.getElementById('setting-bg-hex-input');
  if (bgPrev) bgPrev.style.backgroundColor = baseBg;
  if (bgHexInput && document.activeElement !== bgHexInput) bgHexInput.value = baseBg.toUpperCase();

  // Keep the setup wizard's preview, palettes and hex fields in step
  if (typeof wzSyncAppearance === 'function') wzSyncAppearance();

  // Sync active states on Theme Palettes quick plates
  renderQuickThemePalettes();

  // High-performance crystal transparency
  const isTransparent = !!(settings && settings.enable_transparency !== false);
  root.classList.toggle('transparent-ui', isTransparent);
  const isPanelTint = !!(settings && settings.enable_panel_tint !== false);
  root.classList.toggle('no-panel-tint', !isPanelTint);
  {
    const op = getUiOpacity() / 100;
    root.style.setProperty('--ui-panel-a', String(op));
    root.style.setProperty('--ui-win-a', String(Math.min(0.97, op + 0.23)));
    root.style.setProperty('--ui-bar-a', String(Math.min(0.95, op + 0.15)));
  }

  // UI animations toggle (decorative transitions / slide-ins)
  const uiAnimEnabled = settings && settings.enable_ui_animations !== false;
  root.classList.toggle('no-ui-animations', !uiAnimEnabled);
  applyNotifAnim();
  root.dataset.tabAnim = TAB_ANIM_NAMES.includes(settings && settings.tab_animation) ? settings.tab_animation : 'swipe';

  if (isTransparent) {
    root.style.setProperty('--panel', 'linear-gradient(180deg, rgba(34, 34, 34, 0.65) 0%, rgba(20, 20, 20, 0.45) 100%)');
    root.style.setProperty('--panel-solid', 'rgba(27, 27, 27, 0.85)');
    root.style.setProperty('--header-bg', 'linear-gradient(180deg, rgba(34, 34, 34, 0.8) 0%, rgba(22, 22, 22, 0.65) 100%)');
  } else {
    root.style.setProperty('--panel', 'linear-gradient(180deg, #222222 0%, #1a1a1a 100%)');
    root.style.setProperty('--panel-solid', '#1b1b1b');
    root.style.setProperty('--header-bg', 'linear-gradient(180deg, #222222 0%, #191919 100%)');
  }

  root.style.setProperty('--text', preset.text_color);
  root.style.setProperty('--text-muted', hexToRgba(preset.text_color, 0.6));
  root.style.setProperty('--log-bg', preset.log_bg_color);
  const notifHex = preset.notification_bg_color;
  root.style.setProperty('--notif-bg', notifHex);
  root.style.setProperty('--notif-bg-rgb', hexToRgbTriplet(notifHex));

  // Accent derived
  root.style.setProperty('--accent-dim', hexToRgba(accent, 0.15));
  root.style.setProperty('--accent-glow', hexToRgba(accent, 0.35));

  // Font
  const font = settings.font_family || 'Noto Sans';
  const SYSTEM_FONT_STACK = `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Ubuntu, Cantarell, "Noto Sans", sans-serif`;
  const fontValue = font === 'System Default'
    ? SYSTEM_FONT_STACK
    : `'${font}', 'Noto Sans', ${SYSTEM_FONT_STACK}`;
  root.style.setProperty('--font', fontValue);

  // Background Image Handling (delegated to BG engine)
  if (typeof BG !== 'undefined') {
    BG.applyBackgroundImage();
    updateBackgroundImagePreview(settings.background_image_path || '');
  }
}

// Resolve a stored wallpaper path/URL into something the webview can load.
// Local paths must go through Tauri's asset protocol (bare file:// is blocked).
function bgImageUrl(path) {
  if (!path) return '';
  if (/^(https?|data|blob|asset|http\+asset):/i.test(path)) return path;
  try {
    const convert = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.convertFileSrc;
    if (convert) return convert(path);
  } catch (e) {
    console.error('Failed to convert background image path', e);
  }
  return path;
}

const BG_FIT_CSS = {
  Cover:   { size: 'cover',     repeat: 'no-repeat', pos: 'center' },
  Contain: { size: 'contain',   repeat: 'no-repeat', pos: 'center' },
  Stretch: { size: '100% 100%', repeat: 'no-repeat', pos: 'center' },
  Center:  { size: 'auto',      repeat: 'no-repeat', pos: 'center' },
  Tile:    { size: 'auto',      repeat: 'repeat',    pos: 'top left' },
};

// Resolve a wallpaper path to a URL that actually loads. First try Tauri's
// asset protocol; if the webview refuses it (scope / path quirks), fall back
// to reading the file in Rust and using a data: URL. Cached per path.
const _bgResolve = { path: '', url: null, pending: null };
function testImageUrl(url) {
  return new Promise(resolve => {
    if (!url) return resolve(false);
    const im = new Image();
    im.onload = () => resolve(true);
    im.onerror = () => resolve(false);
    im.src = url;
  });
}
function cachedBgUrl(path) {
  return (_bgResolve.path === path && _bgResolve.url) ? _bgResolve.url : null;
}
function resolveBgImage(path) {
  if (!path) return Promise.resolve(null);
  if (_bgResolve.path === path) {
    if (_bgResolve.url) return Promise.resolve(_bgResolve.url);
    if (_bgResolve.pending) return _bgResolve.pending;
  }
  _bgResolve.path = path;
  _bgResolve.url = null;
  const job = (async () => {
    let url = null;
    if (/^(https?|data|blob):/i.test(path)) {
      url = (await testImageUrl(path)) ? path : null;
    } else {
      const assetUrl = bgImageUrl(path);
      if (await testImageUrl(assetUrl)) {
        url = assetUrl;
      } else {
        try {
          const dataUrl = await api.readBackgroundImage(path);
          if (await testImageUrl(dataUrl)) url = dataUrl;
        } catch (e) {
          console.error('Background image fallback failed:', e);
        }
      }
    }
    if (_bgResolve.path === path) {
      _bgResolve.url = url;
      _bgResolve.pending = null;
    }
    return url;
  })();
  _bgResolve.pending = job;
  // A failed result must not be cached forever (file may be restored/replaced).
  job.then(u => { if (!u && _bgResolve.path === path) _bgResolve.path = ''; });
  return job;
}

function updateBgSliderOutputs() {
  const set = (id, suffix) => {
    const input = document.getElementById('setting-bg-image-' + id);
    const out = document.getElementById('out-bg-image-' + id);
    if (input && out) out.textContent = input.value + suffix;
  };
  set('dim', '%');
  set('brightness', '%');
}

// Rebuilds the live preview card in Settings → Appearance → Image so it
// mirrors exactly what the launcher background will look like.
async function updateBackgroundImagePreview(path) {
  const stage = document.getElementById('bgimg-stage');
  if (!stage) return;
  const imgEl = document.getElementById('bgimg-stage-img');
  const tintEl = document.getElementById('bgimg-stage-tint');
  const dimEl = document.getElementById('bgimg-stage-dim');
  const vigEl = document.getElementById('bgimg-stage-vig');
  const nameEl = document.getElementById('setting-bg-image-selected-text');
  const statusEl = document.getElementById('setting-bg-image-name');
  const controls = document.querySelector('.bgimg-controls-col');
  const emptyLabel = document.querySelector('#bgimg-stage-empty span');

  const val = id => document.getElementById(id);
  const fit = (val('setting-bg-image-fit') || {}).value || 'Cover';
  const dim = parseInt((val('setting-bg-image-dim') || {}).value, 10);
  const brightness = parseInt((val('setting-bg-image-brightness') || {}).value, 10);
  const tint = !!(val('setting-bg-image-tint') || {}).checked;
  const vignette = !!(val('setting-bg-image-vignette') || {}).checked;
  updateBgSliderOutputs();

  if (controls) controls.classList.toggle('is-disabled', !path);

  if (!path) {
    stage.classList.add('empty');
    stage.classList.remove('broken');
    imgEl.style.backgroundImage = 'none';
    if (nameEl) { nameEl.textContent = 'No image selected'; nameEl.title = ''; }
    if (statusEl) { statusEl.textContent = ''; statusEl.classList.remove('error'); }
    if (emptyLabel) emptyLabel.textContent = 'Click to choose an image';
    tintEl.style.opacity = '0'; dimEl.style.opacity = '0'; vigEl.style.opacity = '0';
    return;
  }

  const filename = path.replace(/^.*[\\/]/, '');
  if (nameEl) { nameEl.textContent = filename; nameEl.title = path; }

  const f = BG_FIT_CSS[fit] || BG_FIT_CSS.Cover;
  const quickUrl = cachedBgUrl(path);
  imgEl.style.backgroundImage = quickUrl ? `url("${quickUrl}")` : 'none';
  imgEl.style.backgroundSize = f.size;
  imgEl.style.backgroundRepeat = f.repeat;
  imgEl.style.backgroundPosition = f.pos;
  imgEl.style.filter = `brightness(${Number.isFinite(brightness) ? brightness : 100}%)`;
  imgEl.style.transform = 'none';
  tintEl.style.opacity = tint ? '0.28' : '0';
  dimEl.style.opacity = String((Number.isFinite(dim) ? dim : 35) / 100);
  vigEl.style.opacity = vignette ? '1' : '0';

  stage.classList.remove('empty');
  if (!quickUrl && statusEl) { statusEl.textContent = 'Loading…'; statusEl.classList.remove('error'); }
  const resolved = await resolveBgImage(path);
  // Ignore stale results if the selection changed while loading.
  if ((document.getElementById('setting-bg-image-path') || {}).value !== path) return;
  const ok = !!resolved;
  if (ok) imgEl.style.backgroundImage = `url("${resolved}")`;
  stage.classList.toggle('broken', !ok);
  if (statusEl) {
    statusEl.textContent = ok ? '' : 'Could not load this image. The file may have been moved, deleted or is not a supported format.';
    statusEl.classList.toggle('error', !ok);
  }
  if (emptyLabel) emptyLabel.textContent = ok ? 'Click to choose an image' : 'Image not found — click to choose another';
}

// Color utility: hex -> rgba string
function hexToRgba(hex, alpha) {
  hex = hex.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Color utility: hex -> "r, g, b" triplet (for building rgba() at variable
// alpha in CSS via rgba(var(--x-rgb), 0.5))
function hexToRgbTriplet(hex) {
  hex = (hex || '').replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  return `${r}, ${g}, ${b}`;
}

// Color utility: darken a hex color
function darkenColor(hex, factor) {
  hex = hex.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  const r = Math.round(Math.max(0, (parseInt(hex.slice(0, 2), 16) || 0) * (1 - factor)));
  const g = Math.round(Math.max(0, (parseInt(hex.slice(2, 4), 16) || 0) * (1 - factor)));
  const b = Math.round(Math.max(0, (parseInt(hex.slice(4, 6), 16) || 0) * (1 - factor)));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

// Color utility: HSL to RGB tuple
function hslToRgb(h, s, l) {
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function hue2rgb(p, q, t) {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

// ── Auto-save helpers ──
let _settingsSaveTimer = null;

function collectSettingsFromUI() {
  if (!settings) return;
  const prevFinishedSetup = settings.Finished_setup;
  const prevSetupFinished = settings.setup_finished;
  // Appearance: Colors
  settings.accent_color = currentAccentColor();
  settings.bg_color = (settings && settings.bg_color) || '#0a0a0f';

  // While the setup wizard is open it writes straight into `settings`; the
  // settings-modal controls are unpopulated then and must not overwrite it.
  const setupTabActive = document.getElementById('tab-setup')?.classList.contains('active');
  if (setupTabActive) {
    // nothing to collect
  } else {
    const notifSel = document.getElementById('setting-notif-style');
    if (notifSel) settings.notification_style = normalizeNotifStyleName(notifSel.value);
    const nMax = parseInt((document.getElementById('setting-notif-max') || {}).value, 10);
    const nDur = parseInt((document.getElementById('setting-notif-duration') || {}).value, 10);
    if (Number.isFinite(nMax)) settings.notification_max = Math.min(10, Math.max(1, nMax));
    if (Number.isFinite(nDur)) settings.notification_duration = Math.min(20, Math.max(2, nDur));
    // Appearance: Background & Animation
    settings.background_style = document.getElementById('setting-bg-style').value;
    settings.background_animation_style = document.getElementById('setting-bg-anim-style').value;
  }
  settings.background_animation_speed = parseFloat(document.getElementById('setting-bg-anim-speed').value) || 1.0;
  settings.background_animation_intensity = parseFloat(document.getElementById('setting-bg-anim-intensity').value) || 1.0;
  settings.background_animation_fps = parseInt(document.getElementById('setting-bg-anim-fps').value) || 60;
  settings.enable_transparency = document.getElementById('setting-transparency').checked;
  const panelTintChk = document.getElementById('setting-panel-tint');
  if (panelTintChk) settings.enable_panel_tint = panelTintChk.checked;
  settings.enable_ui_animations = document.getElementById('setting-ui-animations-enable').checked;
  settings.tab_animation = document.getElementById('setting-tab-animation').value || 'swipe';

  // Appearance: Background Image
  settings.use_background_image = document.getElementById('setting-use-bg-image').checked;
  settings.background_image_path = document.getElementById('setting-bg-image-path').value;
  settings.background_image_fit = document.getElementById('setting-bg-image-fit').value;
  const imageDim = parseInt(document.getElementById('setting-bg-image-dim').value);
  settings.background_image_dim = Number.isFinite(imageDim) ? imageDim : 35;
  const imageBrightness = parseInt(document.getElementById('setting-bg-image-brightness').value);
  settings.background_image_brightness = Number.isFinite(imageBrightness) ? imageBrightness : 100;
  settings.background_image_tint = document.getElementById('setting-bg-image-tint').checked;
  settings.background_image_vignette = document.getElementById('setting-bg-image-vignette').checked;

  // Appearance: Font
  settings.font_family = document.getElementById('setting-font-family').value;


  // Behavior
  settings.close_after_launch = document.getElementById('setting-close-on-launch').checked;
  // Sub-option only takes effect while its parent toggle is on, but its own
  // saved value should reflect the checkbox regardless — no need to force
  // it back to the default just because the parent's currently off.
  settings.smart_close_on_launch = document.getElementById('setting-smart-close-on-launch').checked;
  settings.minimize_on_launch = document.getElementById('setting-minimize-on-launch').checked;
  settings.on_game_close = document.getElementById('setting-on-game-close').value;
  settings.enable_system_tray = document.getElementById('setting-system-tray').checked;
  settings.on_launcher_close = document.getElementById('setting-on-launcher-close').value;
  settings.always_hide_to_tray = document.getElementById('setting-always-hide-to-tray').checked;
  settings.check_mod_updates_on_startup = document.getElementById('setting-mod-updates-startup').checked;
  const clickSoundsElCollect = document.getElementById('setting-click-sounds');
  if (clickSoundsElCollect) settings.sound_effects_enabled = clickSoundsElCollect.checked;
  settings.confirm_destructive_actions = document.getElementById('setting-confirm-destructive').checked;
  const autoApplyFiltersElCollect = document.getElementById('setting-auto-apply-instance-filters');
  if (autoApplyFiltersElCollect) settings.auto_apply_instance_filters_in_discover = autoApplyFiltersElCollect.checked;
  const notifyAutoUpdatesElCollect = document.getElementById('setting-notify-auto-mod-updates');
  if (notifyAutoUpdatesElCollect) settings.notify_on_auto_mod_updates = notifyAutoUpdatesElCollect.checked;
  const autoCheckLauncherUpdatesElCollect = document.getElementById('setting-auto-check-launcher-updates');
  if (autoCheckLauncherUpdatesElCollect) settings.auto_check_launcher_updates = autoCheckLauncherUpdatesElCollect.checked;

  // Performance & Java
  const elHwAccelCollect = document.getElementById('setting-hardware-acceleration');
  if (elHwAccelCollect) settings.enable_hardware_acceleration = elHwAccelCollect.checked;
  const elGameDir = document.getElementById('setting-game-dir');
  if (elGameDir) settings.game_directory = elGameDir.value;
  const elMinRam = document.getElementById('setting-min-ram');
  if (elMinRam) settings.min_ram_mb = parseInt(elMinRam.value) || 512;
  const elMaxRam = document.getElementById('setting-max-ram');
  if (elMaxRam) settings.max_ram_mb = parseInt(elMaxRam.value) || 4096;
  const elJavaSelect = document.getElementById('setting-java-select');
  if (elJavaSelect && elJavaSelect.value !== '__browse__') {
    const jp = elJavaSelect.value.trim();
    settings.java_path = jp || null;
  }
  const elJvmArgs = document.getElementById('setting-jvm-args');
  if (elJvmArgs) settings.jvm_args = elJvmArgs.value.trim();
  const elDlThreadsAutoCollect = document.getElementById('setting-download-threads-auto');
  if (elDlThreadsAutoCollect) settings.download_threads_auto = elDlThreadsAutoCollect.checked;
  const elDlThreadsCollect = document.getElementById('setting-download-threads');
  if (elDlThreadsCollect) settings.download_threads = Math.min(16, Math.max(1, parseInt(elDlThreadsCollect.value) || 3));

  // Discord RPC
  settings.enable_discord_rpc = document.getElementById('setting-enable-discord-rpc').checked;
  settings.rpc_show_in_launcher = document.getElementById('setting-rpc-show-in-launcher').checked;
  settings.rpc_show_instance_name = document.getElementById('setting-rpc-show-instance').checked;
  settings.rpc_show_minecraft_version = document.getElementById('setting-rpc-show-version').checked;
  settings.rpc_show_server_ip = document.getElementById('setting-rpc-show-server-ip').checked;
  settings.rpc_show_game_state = document.getElementById('setting-rpc-show-game-state').checked;
  settings.rpc_custom_state_text = document.getElementById('setting-rpc-custom-state').value.trim();

  const appIdSelVal = document.getElementById('setting-rpc-app-id').value;
  if (appIdSelVal === 'custom') {
    settings.rpc_app_id = document.getElementById('setting-rpc-custom-appid').value.trim();
  } else {
    settings.rpc_app_id = appIdSelVal;
  }

  settings.rpc_show_launcher_activity = document.getElementById('setting-rpc-show-launcher-activity').checked;
  settings.rpc_tab_instances = document.getElementById('setting-rpc-tab-instances').checked;
  settings.rpc_tab_mods = document.getElementById('setting-rpc-tab-mods').checked;
  settings.rpc_tab_settings = document.getElementById('setting-rpc-tab-settings').checked;
  settings.rpc_tab_logs = document.getElementById('setting-rpc-tab-logs').checked;

  settings.rpc_state_launching = document.getElementById('setting-rpc-state-launching').checked;
  settings.rpc_state_main_menu = document.getElementById('setting-rpc-state-main-menu').checked;
  settings.rpc_state_singleplayer = document.getElementById('setting-rpc-state-singleplayer').checked;
  settings.rpc_state_multiplayer = document.getElementById('setting-rpc-state-multiplayer').checked;

  // Privacy & Developer
  settings.redact_tokens = document.getElementById('setting-redact-tokens').checked;
  const redactPathsChk2 = document.getElementById('setting-redact-paths');
  if (redactPathsChk2) settings.redact_paths = redactPathsChk2.checked;
  const redactUserPathsChk2 = document.getElementById('setting-redact-user-paths');
  if (redactUserPathsChk2) settings.redact_user_paths = redactUserPathsChk2.checked;
  const hideLaunchCmdChk2 = document.getElementById('setting-hide-launch-command');
  if (hideLaunchCmdChk2) settings.hide_launch_command = hideLaunchCmdChk2.checked;
  settings.debug_mode = document.getElementById('setting-debug-mode').checked;
  const crashRepChk2 = document.getElementById('setting-crash-report-enabled');
  if (crashRepChk2) settings.crash_report_enabled = crashRepChk2.checked;
  const crashHookInp2 = document.getElementById('setting-crash-webhook-url');
  if (crashHookInp2) settings.crash_webhook_url = crashHookInp2.value.trim();
  const uiWatchdogChk2 = document.getElementById('setting-ui-watchdog');
  if (uiWatchdogChk2) settings.ui_watchdog_enabled = uiWatchdogChk2.checked;
  applyUsernamePrivacy();

  // Experimental
  const crashAnalysisChk = document.getElementById('setting-crash-analysis');
  if (crashAnalysisChk) settings.enable_crash_analysis = crashAnalysisChk.checked;
  const autoOpenConsoleChk = document.getElementById('setting-auto-open-console');
  if (autoOpenConsoleChk) settings.auto_open_console_on_launch = autoOpenConsoleChk.checked;
  const openLogWhenCrashChk = document.getElementById('setting-open-log-when-crash');
  if (openLogWhenCrashChk) settings.open_log_when_crash = openLogWhenCrashChk.checked;

  // Network
  const modrinthTokenInp2 = document.getElementById('setting-modrinth-api-token');
  if (modrinthTokenInp2) settings.modrinth_api_token = modrinthTokenInp2.value.trim();
  const curseforgeKeyInp2 = document.getElementById('setting-curseforge-api-key');
  if (curseforgeKeyInp2) settings.curseforge_api_key = curseforgeKeyInp2.value.trim();
  const elybyIdInp2 = document.getElementById('setting-elyby-client-id');
  if (elybyIdInp2) settings.elyby_client_id = elybyIdInp2.value.trim();
  const elybySecretInp2 = document.getElementById('setting-elyby-client-secret');
  if (elybySecretInp2) settings.elyby_client_secret = elybySecretInp2.value.trim();
  const azureIdInp2 = document.getElementById('setting-azure-client-id');
  if (azureIdInp2) settings.azure_client_id = azureIdInp2.value.trim();
  const networkModeSelect2 = document.getElementById('setting-network-mode');
  if (networkModeSelect2) settings.network_mode = networkModeSelect2.value;

  // Preserve Setup Wizard status
  if (prevFinishedSetup !== undefined) settings.Finished_setup = prevFinishedSetup;
  if (prevSetupFinished !== undefined) settings.setup_finished = prevSetupFinished;
}

async function saveSettingsNow() {
  _settingsSavePending = false;
  if (!settings) return;
  const prevDir = settings.game_directory;
  collectSettingsFromUI();
  applyThemeFromSettings();
  try {
    await api.updateSettings(settings);
    if (settings.game_directory !== prevDir) {
      await refreshInstances();
      renderInstanceList();
    }
  } catch (e) { showToast('Failed to save settings: ' + e, 'error'); }
}


// ── Reload launcher ──
// One path for every "Reload" button: write any settings change that is still
// waiting for the 500ms debounce (a bare location.reload() used to throw it
// away), then reload through the native webview like the UI watchdog does.
// Running games are not affected.
let _reloadingLauncher = false;
async function reloadLauncher() {
  if (_reloadingLauncher) return;
  _reloadingLauncher = true;
  try {
    clearTimeout(_settingsSaveTimer);
    if (_settingsSavePending) await saveSettingsNow();
    showToast('Reloading launcher…', 'info');
    await new Promise(r => setTimeout(r, 120)); // let the toast paint
    if (api.reloadLauncher) await api.reloadLauncher();
    else window.location.reload();
  } catch (e) {
    console.warn('[reload] native reload failed, falling back:', e);
    window.location.reload();
  } finally {
    setTimeout(() => { _reloadingLauncher = false; }, 3000);
  }
}

let _settingsSavePending = false;
function saveSettingsDebounced() {
  _settingsSavePending = true;
  clearTimeout(_settingsSaveTimer);
  _settingsSaveTimer = setTimeout(saveSettingsNow, 500);
}

// Cache of the last-fetched Java installation list, keyed by home path,
// so we can re-select the right option after a refresh without re-fetching.
let _lastJavaInstallations = [];

function javaOptionLabel(inst) {
  const kind = inst.source === 'managed' ? ' (downloaded)' : '';
  const bits = inst.is_64bit === false ? ' 32-bit' : '';
  return `Java ${inst.major} — ${inst.version}${bits}${kind}`;
}

// Adds (or updates) a one-off "custom path" option for a manually-browsed
// Java executable/home that isn't part of the auto-detected list, and
// selects it.
function addCustomJavaOption(path, select) {
  const sel = document.getElementById('setting-java-select');
  if (!sel) return;
  const existing = Array.from(sel.options).find(o => o.value === path);
  if (!existing) {
    const opt = document.createElement('option');
    opt.value = path;
    opt.textContent = `Custom: ${path}`;
    // Insert right before the "Browse..." option (always last).
    const browseOpt = Array.from(sel.options).find(o => o.value === '__browse__');
    if (browseOpt) sel.insertBefore(opt, browseOpt);
    else sel.appendChild(opt);
  }
  if (select) sel.value = path;
}

const MANAGED_JAVA_TARGETS = [
  { major: 25, label: 'Java 25' },
  { major: 21, label: 'Java 21' },
  { major: 17, label: 'Java 17' },
  { major: 16, label: 'Java 16' },
  { major: 8, label: 'Java 8' },
];

let _managedJavaInstalling = {}; // major -> { stage, message, percent }

async function renderJavaManager() {
  const cardsContainer = document.getElementById('java-managed-cards-container');
  const customContainer = document.getElementById('java-custom-cards-container');
  const systemContainer = document.getElementById('java-system-list-container');
  const rootPathLabel = document.getElementById('java-managed-root-path-label');
  if (!cardsContainer) return;

  try {
    const rootPath = await api.getManagedJavaRootPath();
    if (rootPathLabel) rootPathLabel.textContent = rootPath;
  } catch (_) {}

  let installs = [];
  try {
    installs = await api.listJavaInstallations();
    _lastJavaInstallations = installs || [];
  } catch (e) {
    installs = _lastJavaInstallations || [];
  }

  // 1. Render Official Managed Runtimes List
  cardsContainer.innerHTML = '';
  MANAGED_JAVA_TARGETS.forEach(target => {
    const installed = (installs || []).find(i => i.major === target.major && i.source === 'managed');
    const isInstalling = _managedJavaInstalling[target.major];

    const row = document.createElement('div');
    row.className = `java-row-item ${installed ? 'installed' : ''}`;

    let actionsHtml = '';

    if (isInstalling) {
      actionsHtml = `
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="font-size:12px; color:var(--accent);">${escapeHtml(isInstalling.stage || 'Installing…')}</span>
          <button type="button" class="btn-java-action" disabled>Installing…</button>
        </div>
      `;
    } else if (installed) {
      actionsHtml = `
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="java-installed-label">Installed ✓</span>
          <button type="button" class="btn-java-action btn-delete-managed-java" data-major="${target.major}" title="Uninstall Java ${target.major}" style="color:#ef4444; border-color:rgba(239,68,68,0.35);">
            Uninstall
          </button>
        </div>
      `;
    } else {
      actionsHtml = `
        <button type="button" class="btn-java-action btn-install-java" data-major="${target.major}">
          Install
        </button>
      `;
    }

    row.innerHTML = `
      <div class="java-row-info" style="display:flex; flex-direction:row; align-items:center; gap:10px;">
        <span class="java-num-icon">${target.major}</span>
        <div class="java-row-title">
          <span>${escapeHtml(target.label)}</span>
        </div>
      </div>
      <div class="java-row-actions">
        ${actionsHtml}
      </div>
    `;

    cardsContainer.appendChild(row);
  });

  // Attach Managed List Listeners (Install & Uninstall)
  cardsContainer.querySelectorAll('.btn-install-java').forEach(btn => {
    btn.addEventListener('click', async () => {
      const major = parseInt(btn.getAttribute('data-major'));
      if (!major) return;
      btn.disabled = true;
      btn.textContent = 'Installing…';
      _managedJavaInstalling[major] = { stage: 'Downloading', message: `Downloading Java ${major}…`, percent: 10 };
      renderJavaManager();
      try {
        await api.installManagedJava(major);
        showToast(`Java ${major} successfully installed!`, 'success');
      } catch (e) {
        showToast(`Failed to install Java ${major}: ${e}`, 'error');
      } finally {
        delete _managedJavaInstalling[major];
        await renderJavaManager();
        await populateJavaDropdown(settings && settings.java_path);
      }
    });
  });

  cardsContainer.querySelectorAll('.btn-delete-managed-java').forEach(btn => {
    btn.addEventListener('click', async () => {
      const major = parseInt(btn.getAttribute('data-major'));
      if (!major) return;
      btn.disabled = true;
      btn.textContent = 'Removing…';
      try {
        await api.deleteManagedJava(major);
        showToast(`Java ${major} uninstalled.`, 'info');
      } catch (e) {
        showToast(`Failed to uninstall Java ${major}: ${e}`, 'error');
      } finally {
        await renderJavaManager();
        await populateJavaDropdown(settings && settings.java_path);
      }
    });
  });

  // 2. Render Custom Javas List
  if (customContainer) {
    customContainer.innerHTML = '';
    const customInstalls = (installs || []).filter(i => i.source === 'custom');
    if (customInstalls.length === 0) {
      customContainer.innerHTML = `
        <div style="font-size:12px; color:var(--text-muted); padding:10px 14px; background:rgba(255,255,255,0.02); border:1px dashed var(--panel-border); border-radius:calc(6px * var(--rk, 1));">
          No custom Java installations added yet. Click "Browse for Java…" above to select an installed Java path.
        </div>
      `;
    } else {
      customInstalls.forEach(inst => {
        const item = document.createElement('div');
        item.className = 'java-row-item';
        item.innerHTML = `
          <div class="java-row-info" style="display:flex; flex-direction:row; align-items:center; gap:10px;">
            <span class="java-num-icon">${inst.major || '?'}</span>
            <div class="java-row-title">
              <span>Java ${inst.major} (Custom)</span>
            </div>
          </div>
          <div class="java-row-actions">
            <button type="button" class="btn-java-action btn-remove-custom-java" data-path="${escapeHtml(inst.path)}">
              Remove
            </button>
          </div>
        `;
        customContainer.appendChild(item);
      });

      customContainer.querySelectorAll('.btn-remove-custom-java').forEach(btn => {
        btn.addEventListener('click', async () => {
          const path = btn.getAttribute('data-path');
          if (!path) return;
          try {
            await api.removeCustomJavaPath(path);
            showToast('Custom Java path removed.', 'info');
          } catch (e) {
            showToast(`Could not remove Java path: ${e}`, 'error');
          } finally {
            await renderJavaManager();
            await populateJavaDropdown(settings && settings.java_path);
          }
        });
      });
    }
  }

  // 3. Render Detected System Javas List
  if (systemContainer) {
    systemContainer.innerHTML = '';
    const systemInstalls = (installs || []).filter(i => i.source === 'system');
    if (systemInstalls.length === 0) {
      systemContainer.innerHTML = `
        <div style="font-size:12px; color:var(--text-muted); padding:8px 12px; opacity:0.7;">
          No standard system JREs found in PATH or standard system directories.
        </div>
      `;
    } else {
      systemInstalls.forEach(inst => {
        const item = document.createElement('div');
        item.className = 'java-row-item';
        item.innerHTML = `
          <div class="java-row-info" style="display:flex; flex-direction:row; align-items:center; gap:10px;">
            <span class="java-num-icon">${inst.major || '?'}</span>
            <div class="java-row-title">
              <span>Java ${inst.major}</span>
            </div>
          </div>
          <div class="java-row-actions">
            <span style="font-size:11px; opacity:0.6; padding:4px 8px;">System</span>
          </div>
        `;
        systemContainer.appendChild(item);
      });
    }
  }
}

// Fetches every detected Java installation (system + previously downloaded)
// and rebuilds the Settings dropdown, preserving `currentValue` as the
// selected option (adding it as a "custom" entry if it isn't in the list).
async function populateJavaDropdown(currentValue, showFeedback) {
  const sel = document.getElementById('setting-java-select');
  if (!sel) return;

  let installs = [];
  try {
    installs = await api.listJavaInstallations();
    _lastJavaInstallations = installs || [];
  } catch (e) {
    if (showFeedback) showToast('Could not scan for Java installs: ' + e, 'error');
    installs = _lastJavaInstallations;
  }

  sel.innerHTML = '';
  const smartOpt = document.createElement('option');
  smartOpt.value = '';
  smartOpt.textContent = '✦ Smart Java Detection (Recommended)';
  sel.appendChild(smartOpt);

  (installs || []).forEach(inst => {
    const opt = document.createElement('option');
    opt.value = inst.path;
    opt.textContent = javaOptionLabel(inst);
    sel.appendChild(opt);
  });

  const browseOpt = document.createElement('option');
  browseOpt.value = '__browse__';
  browseOpt.textContent = 'Browse for custom Java…';
  sel.appendChild(browseOpt);

  const wanted = currentValue || '';
  const matches = Array.from(sel.options).some(o => o.value === wanted);
  if (wanted && !matches) {
    addCustomJavaOption(wanted, true);
  } else {
    sel.value = wanted;
  }

  if (showFeedback) {
    const count = (installs || []).length;
    showToast(`Found ${count} Java installation${count === 1 ? '' : 's'}.`, 'success');
  }
}

function initSettings() {
  // All checkboxes and selects save immediately on change
  const immediateIds = [
    'setting-bg-style', 'setting-bg-anim-style', 'setting-notif-max', 'setting-notif-duration',
    'setting-bg-anim-speed', 'setting-bg-anim-intensity', 'setting-bg-anim-fps',
    'setting-transparency', 'setting-panel-tint', 'setting-ui-animations-enable', 'setting-tab-animation',
    'setting-use-bg-image', 'setting-bg-image-fit',
    'setting-bg-image-dim', 'setting-bg-image-brightness',
    'setting-bg-image-tint', 'setting-bg-image-vignette',
    'setting-font-family',
    'setting-close-on-launch', 'setting-smart-close-on-launch', 'setting-minimize-on-launch',
    'setting-on-game-close', 'setting-system-tray',
    'setting-on-launcher-close', 'setting-always-hide-to-tray',
    'setting-mod-updates-startup', 'setting-confirm-destructive',
    'setting-auto-apply-instance-filters',
    'setting-notify-auto-mod-updates', 'setting-auto-check-launcher-updates',
    'setting-enable-discord-rpc',
    'setting-rpc-show-in-launcher', 'setting-rpc-show-instance', 'setting-rpc-show-version',
    'setting-rpc-show-server-ip', 'setting-rpc-show-game-state',
    'setting-rpc-app-id',
    'setting-rpc-show-launcher-activity',
    'setting-rpc-tab-instances', 'setting-rpc-tab-mods',
    'setting-rpc-tab-settings', 'setting-rpc-tab-logs',
    'setting-rpc-state-launching', 'setting-rpc-state-main-menu',
    'setting-rpc-state-singleplayer', 'setting-rpc-state-multiplayer',
    'setting-redact-tokens', 'setting-redact-paths', 'setting-redact-user-paths', 'setting-hide-launch-command',
    'setting-debug-mode',
    'setting-crash-report-enabled', 'setting-crash-webhook-url', 'setting-ui-watchdog',
    'setting-crash-analysis',
    'setting-auto-open-console',
    'setting-open-log-when-crash',
    'setting-hardware-acceleration',
    'setting-network-mode',
    'setting-modrinth-api-token', 'setting-curseforge-api-key',
    'setting-elyby-client-id', 'setting-elyby-client-secret', 'setting-azure-client-id',
  ];
  immediateIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', saveSettingsNow);
  });

  document.querySelectorAll('.api-row-reset').forEach(btn => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById(btn.dataset.resetFor);
      if (!inp) return;
      inp.value = '';
      saveSettingsNow();
    });
  });

  // Crash Reports → "Send test report"
  document.getElementById('btn-test-crash-report')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-test-crash-report');
    const status = document.getElementById('crash-report-test-status');
    const url = (document.getElementById('setting-crash-webhook-url')?.value || '').trim();
    if (!url) {
      const m = "Enter your own webhook URL to test — the default webhook can't be tested.";
      if (status) status.textContent = m;
      showToast(m, 'error');
      return;
    }
    btn.disabled = true;
    if (status) status.textContent = 'Sending…';
    try {
      const msg = await api.sendTestCrashReport(url);
      if (status) status.textContent = msg;
      showToast(msg, 'success');
    } catch (e) {
      if (status) status.textContent = String(e);
      showToast('Test report failed: ' + e, 'error');
    } finally {
      btn.disabled = false;
    }
  }, { once: false });

  const hwAccelEl = document.getElementById('setting-hardware-acceleration');
  if (hwAccelEl) {
    hwAccelEl.addEventListener('change', () => {
      showToast('Hardware acceleration updated. Please restart the launcher for changes to take effect.', 'info', 'Restart Required');
    });
  }

  // Notification style gets its own live preview: fire a toast in the new
  // style right away so the change is obvious without waiting for some
  // other action to trigger a notification later.
  ['setting-notif-max', 'setting-notif-duration'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => {
      updateNotifSliderOutputs();
      if (settings) {
        settings.notification_max = parseInt(document.getElementById('setting-notif-max').value, 10);
        settings.notification_duration = parseInt(document.getElementById('setting-notif-duration').value, 10);
      }
    });
  });

  // Text, number, and range inputs use debounced save
  const debouncedIds = [
    'setting-bg-anim-speed', 'setting-bg-anim-fps',
    'setting-bg-image-path',
    'setting-game-dir', 'setting-min-ram', 'setting-max-ram',
    'setting-jvm-args', 'setting-download-threads',
    'setting-rpc-custom-state', 'setting-rpc-custom-appid',
  ];
  debouncedIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', saveSettingsDebounced);
  });

  // App ID select dropdown listener for Custom input visibility
  const appIdSel = document.getElementById('setting-rpc-app-id');
  if (appIdSel) {
    appIdSel.addEventListener('change', () => {
      const wrap = document.getElementById('rpc-custom-appid-wrap');
      if (wrap) {
        if (appIdSel.value === 'custom') wrap.classList.remove('hidden');
        else wrap.classList.add('hidden');
      }
    });
  }

  // Java Version dropdown
  const javaSelectEl = document.getElementById('setting-java-select');
  if (javaSelectEl) {
    javaSelectEl.addEventListener('change', async () => {
      if (javaSelectEl.value === '__browse__') {
        try {
          const picked = await window.__TAURI__.dialog.open({ multiple: false });
          if (picked) {
            const path = Array.isArray(picked) ? picked[0] : picked;
            addCustomJavaOption(path, true);
            if (settings) settings.java_path = path;
            saveSettingsNow();
          } else {
            // User cancelled the picker — fall back to whatever was
            // actually selected before (usually Smart Detection).
            javaSelectEl.value = (settings && settings.java_path) || '';
          }
        } catch (e) {
          showToast('Could not open Java file picker: ' + e, 'error');
          javaSelectEl.value = (settings && settings.java_path) || '';
        }
        return;
      }
      saveSettingsNow();
    });
  }

  // Concurrent downloads: live-update the readout as the slider moves, and
  // dim/lock the manual slider whenever "Automatic" is checked.
  const dlThreadsAutoEl = document.getElementById('setting-download-threads-auto');
  const dlThreadsEl = document.getElementById('setting-download-threads');
  const dlThreadsValueEl = document.getElementById('download-threads-value');
  const dlThreadsWrapEl = document.getElementById('download-threads-manual-wrap');
  if (dlThreadsEl && dlThreadsValueEl) {
    dlThreadsEl.addEventListener('input', () => {
      dlThreadsValueEl.textContent = dlThreadsEl.value;
    });
  }
  if (dlThreadsAutoEl) {
    dlThreadsAutoEl.addEventListener('change', () => {
      if (dlThreadsWrapEl) {
        dlThreadsWrapEl.style.opacity = dlThreadsAutoEl.checked ? '0.5' : '1';
        dlThreadsWrapEl.style.pointerEvents = dlThreadsAutoEl.checked ? 'none' : 'auto';
      }
      collectSettingsFromUI();
      saveSettingsNow();
    });
  }

  const refreshJavaBtn = document.getElementById('btn-refresh-java');
  if (refreshJavaBtn) {
    refreshJavaBtn.addEventListener('click', async () => {
      const prevValue = javaSelectEl ? javaSelectEl.value : '';
      refreshJavaBtn.disabled = true;
      const prevLabel = refreshJavaBtn.textContent;
      refreshJavaBtn.textContent = '⟳ Scanning…';
      try {
        await populateJavaDropdown(prevValue, true);
        await renderJavaManager();
      } finally {
        refreshJavaBtn.disabled = false;
        refreshJavaBtn.textContent = prevLabel;
      }
    });
  }

  // Java Manager Panel Event Handlers
  const btnRefreshJavaManager = document.getElementById('btn-refresh-java-manager');
  if (btnRefreshJavaManager) {
    btnRefreshJavaManager.addEventListener('click', async () => {
      btnRefreshJavaManager.disabled = true;
      try {
        await renderJavaManager();
        await populateJavaDropdown(settings && settings.java_path, true);
      } finally {
        btnRefreshJavaManager.disabled = false;
      }
    });
  }

  const btnOpenManagedDir = document.getElementById('btn-open-managed-java-dir');
  if (btnOpenManagedDir) {
    btnOpenManagedDir.addEventListener('click', async () => {
      try {
        await api.openManagedJavaDir();
      } catch (e) {
        showToast('Failed to open folder: ' + e, 'error');
      }
    });
  }

  const btnOpenJavaDirLink = document.getElementById('btn-open-java-dir-link');
  if (btnOpenJavaDirLink) {
    btnOpenJavaDirLink.addEventListener('click', async () => {
      try {
        await api.openManagedJavaDir();
      } catch (e) {
        showToast('Failed to open folder: ' + e, 'error');
      }
    });
  }

  const btnAddCustomJava = document.getElementById('btn-add-custom-java');
  if (btnAddCustomJava) {
    btnAddCustomJava.addEventListener('click', async () => {
      try {
        const picked = await window.__TAURI__.dialog.open({ multiple: false, title: 'Select Java Executable or Home Directory' });
        if (picked) {
          const path = Array.isArray(picked) ? picked[0] : picked;
          const added = await api.addCustomJavaPath(path);
          showToast(`Added Java ${added.major} (v${added.version})!`, 'success');
          await renderJavaManager();
          await populateJavaDropdown(path);
        }
      } catch (e) {
        showToast('Could not add custom Java: ' + e, 'error');
      }
    });
  }

  // Show progress while Smart Java Detection downloads a missing runtime —
  // gets its own card in the downloads menu (id must match the backend's
  // `java-<major>` cancel-flag id so Cancel actually aborts the transfer).
  const javaWidgetActive = {};
  const javaInstallActive = {};
  api.onJavaInstallProgress((event) => {
    const p = event.payload || {};
    const major = p.major;
    const dlId = `java-${major}`;

    if (p.stage === 'done' || p.stage === 'error') {
      delete javaInstallActive[major];
      javaInstallInProgress = Object.keys(javaInstallActive).length > 0;

      if (javaWidgetActive[major]) {
        delete javaWidgetActive[major];
        if (dlWidgetGeneric) dlWidgetGeneric.end(dlId, p.stage !== 'error', p.message);
      } else {
        showToast(p.message, p.stage === 'error' ? 'error' : 'success', 'Smart Java Detection');
      }
      if (p.stage === 'done' && javaSelectEl) populateJavaDropdown(javaSelectEl.value);
      return;
    }

    javaInstallActive[major] = true;
    javaInstallInProgress = true;

    if (!javaWidgetActive[major]) {
      javaWidgetActive[major] = true;
      if (dlWidgetGeneric) {
        dlWidgetGeneric.begin(dlId, 'Smart Java Detection', p.message, { determinate: true, icon: 'java' });
      }
    }
    if (dlWidgetGeneric) dlWidgetGeneric.update(dlId, undefined, p.message, p.percent);
  });

  // Background image file picker
  const bgImageBrowseBtn = document.getElementById('btn-browse-bg-image');
  const bgImageClearBtn = document.getElementById('btn-clear-bg-image');
  const bgImageStage = document.getElementById('bgimg-stage');
  const bgPathEl = () => document.getElementById('setting-bg-image-path');

  const browseBgImage = async () => {
    try {
      const dialog = window.__TAURI__ && window.__TAURI__.dialog;
      if (!dialog || !dialog.open) throw new Error('file dialog unavailable');
      const picked = await dialog.open({
        multiple: false,
        directory: false,
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'] }],
      });
      if (!picked) return;
      const path = Array.isArray(picked) ? picked[0] : (picked.path || picked);
      if (!path) return;
      bgPathEl().value = path;
      document.getElementById('setting-use-bg-image').checked = true;
      await updateBackgroundImagePreview(path);
      await saveSettingsNow();
    } catch (e) {
      showToast('Could not open image picker: ' + e, 'error');
    }
  };
  if (bgImageBrowseBtn) bgImageBrowseBtn.addEventListener('click', browseBgImage);
  if (bgImageStage) {
    bgImageStage.addEventListener('click', browseBgImage);
    bgImageStage.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); browseBgImage(); }
    });
  }
  if (bgImageClearBtn) {
    bgImageClearBtn.addEventListener('click', async () => {
      bgPathEl().value = '';
      document.getElementById('setting-use-bg-image').checked = false;
      await updateBackgroundImagePreview('');
      await saveSettingsNow();
    });
  }

  // Sliders / toggles: update the preview + live background while dragging.
  // Persisting happens on `change` (via immediateIds above), not on every tick.
  let _bgLiveRaf = 0;
  const bgLive = () => {
    if (_bgLiveRaf) return;
    _bgLiveRaf = requestAnimationFrame(() => {
      _bgLiveRaf = 0;
      collectSettingsFromUI();
      updateBackgroundImagePreview(bgPathEl().value || '');
      if (typeof BG !== 'undefined') BG.applyBackgroundImage();
    });
  };
  [
    'setting-use-bg-image',
    'setting-bg-image-fit',
    'setting-bg-image-dim',
    'setting-bg-image-brightness',
    'setting-bg-image-tint',
    'setting-bg-image-vignette',
  ].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', bgLive);
    el.addEventListener('change', bgLive);
  });

  document.getElementById('btn-reset-bg-image')?.addEventListener('click', async () => {
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal('setting-bg-image-fit', 'Cover');
    setVal('setting-bg-image-dim', 35);
    setVal('setting-bg-image-brightness', 100);
    document.getElementById('setting-bg-image-tint').checked = false;
    document.getElementById('setting-bg-image-vignette').checked = true;
    bgLive();
    await saveSettingsNow();
  });
  updateBgSliderOutputs();

  // ── Notification looks: quick plates, gallery, test button ──
  populateNotifStyleSelects();
  renderNotifPlates();
  document.getElementById('btn-browse-all-notif')?.addEventListener('click', openNotifGallery);
  document.getElementById('btn-test-notif')?.addEventListener('click', fireTestNotifications);
  document.getElementById('btn-gallery-test-notif')?.addEventListener('click', fireTestNotifications);

  // Color pickers in Settings: Accent Color & Background Base Color
  document.getElementById('btn-open-accent-picker')?.addEventListener('click', () => {
    openCustomColorPicker({
      title: 'Accent Color',
      type: 'accent',
      initialColor: currentAccentColor(),
      onLiveChange: (hex) => {
        applyAccentColorLive(hex);
      },
      onApply: (hex) => {
        applyAccentColorLive(hex);
        applyThemeFromSettings();
        saveSettingsNow();
      }
    });
  });

  // Editable Hex Input for Accent Color
  const settingAccentHexInput = document.getElementById('setting-accent-hex-input');
  if (settingAccentHexInput) {
    const handleHex = () => {
      let val = settingAccentHexInput.value.trim();
      if (!val.startsWith('#')) val = '#' + val;
      if (/^#[0-9a-f]{6}$/i.test(val)) {
        applyAccentColorLive(val);
      }
    };
    settingAccentHexInput.addEventListener('input', handleHex);
    settingAccentHexInput.addEventListener('change', () => {
      handleHex();
      saveSettingsNow();
    });
  }

  // Theme Palettes "More Palettes" button
  document.getElementById('btn-browse-all-palettes')?.addEventListener('click', () => {
    openThemePalettesModal();
  });

  document.getElementById('btn-reset-accent-color')?.addEventListener('click', () => {
    applyAccentColorLive(ACCENT_DEFAULT);
    applyThemeFromSettings();
    saveSettingsNow();
    showToast('Accent color reset to default silver', 'info');
  });

  document.getElementById('btn-open-bg-color-picker')?.addEventListener('click', () => {
    openCustomColorPicker({
      title: 'Background Base Color',
      type: 'bg',
      initialColor: (settings && settings.bg_color) || '#0A0A0F',
      onLiveChange: (hex) => {
        applyBgColorLive(hex);
      },
      onApply: (hex) => {
        applyBgColorLive(hex);
        applyThemeFromSettings();
        saveSettingsNow();
      }
    });
  });

  // Editable Hex Input for Background Base Color
  const settingBgHexInput = document.getElementById('setting-bg-hex-input');
  if (settingBgHexInput) {
    const handleHex = () => {
      let val = settingBgHexInput.value.trim();
      if (!val.startsWith('#')) val = '#' + val;
      if (/^#[0-9a-f]{6}$/i.test(val)) {
        applyBgColorLive(val);
        applyThemeFromSettings();
        saveSettingsDebounced();
      }
    };
    settingBgHexInput.addEventListener('input', handleHex);
    settingBgHexInput.addEventListener('change', () => {
      handleHex();
      saveSettingsNow();
    });
  }

  document.getElementById('btn-reset-bg-color')?.addEventListener('click', () => {
    applyBgColorLive('#0A0A0F');
    applyThemeFromSettings();
    saveSettingsNow();
    showToast('Background base color reset to default dark', 'info');
  });

  // Hidden instances (Settings → Performance & Java)
  renderHiddenInstancesSettings();

  // Reopen Setup Wizard
  const reopenSetupBtn = document.getElementById('btn-reopen-setup');
  if (reopenSetupBtn) {
    reopenSetupBtn.addEventListener('click', () => {
      openSetupWizard(true);
    });
  }

  // System Info & Updates Panel (About tab)
  updateAboutSystemInfo();

  // Open Zero Launcher Folder (About & Initial Setup card)
  const openLauncherFolderBtn = document.getElementById('btn-open-launcher-folder');
  if (openLauncherFolderBtn) {
    openLauncherFolderBtn.addEventListener('click', async () => {
      try {
        await api.openLauncherFolder();
      } catch (e) {
        console.error('Failed to open Zero Launcher folder:', e);
        showToast('Failed to open folder: ' + e, 'error');
      }
    });
  }

  // Reset All Settings
  const resetBtn = document.getElementById('btn-reset-settings');
  if (resetBtn) {
    resetBtn.addEventListener('click', async () => {
      const proceed = await showConfirmDialog({
        type: 'warning',
        title: 'Reset Settings',
        message: 'Reset all settings to default? This cannot be undone.',
        confirmText: 'Reset to Defaults',
        isDanger: true,
      });
      if (!proceed) return;
      try {
        // Drop any save still waiting on the debounce - it would put the old
        // values straight back right after the reset.
        clearTimeout(_settingsSaveTimer);
        _settingsSavePending = false;
        // The real defaults live in Rust (LauncherSettings::default()); the
        // backend keeps the game directory, setup flags, Java paths and API
        // keys, resets everything else and returns the fresh settings.
        settings = await api.resetSettings();
        ensureAccentFields();
        try {
          localStorage.setItem('zl-accent', currentAccentColor());
          localStorage.setItem('zl-anim', settings.background_animation_style || 'Build Plate');
        } catch (_) {}
        populateSettingsUI();
        applyThemeFromSettings();
        BG.applyBackgroundImage();
        showToast('Settings reset to defaults', 'success');
      } catch (e) {
        showToast('Failed to reset settings: ' + e, 'error');
      }
    });
  }

  // Settings Modal Open/Close Buttons
  const openSettingsBtn = document.getElementById('btn-open-settings-modal');
  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', () => {
      const overlay = document.getElementById('settings-modal-overlay');
      if (overlay && !overlay.classList.contains('hidden')) {
        closeSettingsModal();
      } else {
        openSettingsModal();
      }
    });
  }

  const closeSettingsBtn = document.getElementById('btn-close-settings-modal');
  if (closeSettingsBtn) {
    closeSettingsBtn.addEventListener('click', () => {
      closeSettingsModal();
    });
  }

  // Close modal when clicking outside on overlay backdrop
  const settingsOverlay = document.getElementById('settings-modal-overlay');
  if (settingsOverlay) {
    settingsOverlay.addEventListener('click', (e) => {
      if (e.target === settingsOverlay) {
        closeSettingsModal();
      }
    });
  }

  // Sidebar Tab Switching (Left navigation pane)
  const navBtns = document.querySelectorAll('.settings-modal-sidebar .settings-nav-btn');
  const savedActiveSection = localStorage.getItem('zero_settings_last_section') || 'appearance';
  switchSettingsSection(savedActiveSection);

  navBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('active')) return; // already on this section
      const targetSection = btn.dataset.section;
      if (targetSection) {
        switchSettingsSection(targetSection);
      }
    });
  });

  initSettingsSearch();
}

let _settingsCloseTimer = null;

function openSettingsModal(targetSection) {
  const overlay = document.getElementById('settings-modal-overlay');
  if (!overlay) return;

  // Cancel any pending close from a quick close → reopen.
  if (_settingsCloseTimer) { clearTimeout(_settingsCloseTimer); _settingsCloseTimer = null; }
  overlay.classList.remove('closing');

  // Reset search state on modal open
  const searchInput = document.getElementById('settings-search-input');
  const clearBtn = document.getElementById('settings-search-clear');
  const resultsDropdown = document.getElementById('settings-search-results');
  if (searchInput) searchInput.value = '';
  if (clearBtn) clearBtn.classList.add('hidden');
  if (resultsDropdown) {
    resultsDropdown.classList.add('hidden');
    resultsDropdown.innerHTML = '';
  }
  if (targetSection) switchSettingsSection(targetSection);

  // Fill in the controls first so nothing visibly flips while animating in.
  loadSettings();

  overlay.classList.remove('hidden');
  document.body.classList.add('settings-modal-active');

  // Heavier work runs after the first frames have painted so it doesn't
  // compete with the opening animation.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (overlay.classList.contains('hidden') || overlay.classList.contains('closing')) return;
    // Pause heavy background systems (Canvas particle loop, WebGL 3D skin viewers)
    if (typeof BG !== 'undefined' && BG.pause) BG.pause();
    if (skinMiniPreviewInstance) skinMiniPreviewInstance.renderPaused = true;
    renderHiddenInstancesSettings();
    renderJavaManager();
    updateAboutSystemInfo();
  }));
}

function closeSettingsModal() {
  const overlay = document.getElementById('settings-modal-overlay');
  if (!overlay || overlay.classList.contains('hidden') || overlay.classList.contains('closing')) return;
  document.body.classList.remove('settings-modal-active');
  overlay.classList.add('closing');

  if (_settingsCloseTimer) clearTimeout(_settingsCloseTimer);
  _settingsCloseTimer = setTimeout(() => {
    _settingsCloseTimer = null;
    overlay.classList.add('hidden');
    overlay.classList.remove('closing');
    // Resume background engine
    if (typeof BG !== 'undefined' && BG.resume) BG.resume();
    // Fully resume and refresh the 3D player skin preview
    showSkinMiniPreview();
  }, 210);
}

function switchSettingsSection(sectionName) {
  const navBtns = document.querySelectorAll('.settings-modal-sidebar .settings-nav-btn');
  const panels = document.querySelectorAll('.settings-modal-content .settings-tab-panel');
  if (!navBtns.length || !panels.length) return;

  let found = false;
  navBtns.forEach(btn => {
    const isTarget = btn.dataset.section === sectionName;
    btn.classList.toggle('active', isTarget);
    if (isTarget) found = true;
  });

  // Fallback to first if sectionName not matched
  if (!found && navBtns.length > 0) {
    navBtns[0].classList.add('active');
    sectionName = navBtns[0].dataset.section;
  }

  // Which section was showing before, and which way are we moving through
  // the sidebar? (Used to slide the new panel in from that direction.)
  const prevPanel = Array.from(panels).find(p => p.classList.contains('active'));
  const prevName = prevPanel ? prevPanel.id.replace(/^settings-panel-/, '') : null;
  const order = Array.from(navBtns).map(b => b.dataset.section);
  const goingDown = prevName == null || order.indexOf(sectionName) >= order.indexOf(prevName);

  panels.forEach(panel => {
    panel.classList.remove('panel-enter-down', 'panel-enter-up');
    panel.classList.toggle('active', panel.id === `settings-panel-${sectionName}`);
  });

  if (prevName && prevName !== sectionName) {
    const targetPanel = document.getElementById(`settings-panel-${sectionName}`);
    const settingsOverlay = document.getElementById('settings-modal-overlay');
    const visible = settingsOverlay && !settingsOverlay.classList.contains('hidden');
    if (targetPanel && visible) {
      const cls = goingDown ? 'panel-enter-down' : 'panel-enter-up';
      // Reflow so the animation restarts even on quick repeated switches.
      void targetPanel.offsetWidth;
      targetPanel.classList.add(cls);
      setTimeout(() => targetPanel.classList.remove(cls), 700);
    }
  }

  if (sectionName === 'java-manager' || sectionName === 'java') {
    renderJavaManager();
  }

  if (sectionName === 'storage') {
    renderStoragePanel();
  }

  if (sectionName === 'shortcuts') {
    renderShortcutsPanel();
  }

  if (sectionName) {
    localStorage.setItem('zero_settings_last_section', sectionName);
  }
}

// ── Shortcuts panel (Settings → Shortcuts) ──
const IS_WINDOWS_UA = /Win/i.test(navigator.platform) || /Windows/i.test(navigator.userAgent);
const SHORTCUT_MENU_LABEL = IS_WINDOWS_UA ? 'Start Menu' : 'Search / App Menu';
let shortcutsLoading = false;
let shortcutsCache = [];
let editingShortcutId = null;

function closeEditShortcutModal() {
  const overlay = document.getElementById('edit-shortcut-overlay');
  if (overlay) overlay.classList.add('hidden');
  editingShortcutId = null;
}

function initShortcutsPanelOnce() {
  const refreshBtn = document.getElementById('btn-shortcuts-refresh');
  if (!refreshBtn || refreshBtn.dataset.ready) return;
  refreshBtn.dataset.ready = '1';
  refreshBtn.addEventListener('click', () => renderShortcutsPanel());

  const label = document.getElementById('edit-shortcut-appmenu-label');
  if (label) label.textContent = SHORTCUT_MENU_LABEL;

  document.getElementById('btn-close-edit-shortcut')?.addEventListener('click', closeEditShortcutModal);
  document.getElementById('btn-edit-shortcut-cancel')?.addEventListener('click', closeEditShortcutModal);
  document.getElementById('btn-edit-shortcut-save')?.addEventListener('click', saveEditedShortcut);
}

async function openEditShortcutModal(sc) {
  const overlay = document.getElementById('edit-shortcut-overlay');
  if (!overlay) return;
  editingShortcutId = sc.id;
  console.log('[Shortcuts] Editing shortcut', sc.id, sc.name);

  const instEl = document.getElementById('edit-shortcut-instance');
  const nameEl = document.getElementById('edit-shortcut-name');
  const accEl = document.getElementById('edit-shortcut-account');
  const deskEl = document.getElementById('edit-shortcut-desktop');
  const menuEl = document.getElementById('edit-shortcut-appmenu');
  const offEl = document.getElementById('edit-shortcut-offline');

  if (instEl) {
    instEl.textContent = `Launches: ${sc.instance_name}` + (sc.minecraft_version ? ` • ${sc.minecraft_version}` : '');
  }
  if (nameEl) nameEl.value = sc.name;
  if (deskEl) deskEl.checked = !!sc.desktop;
  if (menuEl) menuEl.checked = !!sc.app_menu;
  if (offEl) offEl.checked = !!sc.offline;

  if (accEl) {
    accEl.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'Active / Last Used Account';
    accEl.appendChild(def);
    let accounts = [];
    try { accounts = await api.getAccounts(); } catch (e) { console.warn('[Shortcuts] could not load accounts:', e); }
    (accounts || []).forEach(acc => {
      const o = document.createElement('option');
      o.value = acc.id;
      o.textContent = acc.username + (acc.account_type ? ` [${acc.account_type}]` : '') + (acc.is_active ? ' ★' : '');
      accEl.appendChild(o);
    });
    // Account was deleted since the shortcut was made → keep it selectable so nothing is lost silently.
    if (sc.account_id && !(accounts || []).some(a => a.id === sc.account_id)) {
      const o = document.createElement('option');
      o.value = sc.account_id;
      o.textContent = 'Unknown account (' + sc.account_id.slice(0, 8) + '…)';
      accEl.appendChild(o);
    }
    accEl.value = sc.account_id || '';
  }

  overlay.classList.remove('hidden');
}

async function saveEditedShortcut() {
  if (!editingShortcutId) return;
  const nameEl = document.getElementById('edit-shortcut-name');
  const accEl = document.getElementById('edit-shortcut-account');
  const deskEl = document.getElementById('edit-shortcut-desktop');
  const menuEl = document.getElementById('edit-shortcut-appmenu');
  const offEl = document.getElementById('edit-shortcut-offline');
  const saveBtn = document.getElementById('btn-edit-shortcut-save');

  if (!deskEl.checked && !menuEl.checked) {
    showToast('Pick at least one location, or delete the shortcut instead.', 'error');
    return;
  }

  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';
  try {
    const msg = await api.updateShortcut(
      editingShortcutId,
      nameEl.value.trim(),
      accEl.value,
      offEl.checked,
      deskEl.checked,
      menuEl.checked
    );
    console.log('[Shortcuts] Saved shortcut', editingShortcutId);
    showToast(msg || 'Shortcut updated', 'success');
    closeEditShortcutModal();
    renderShortcutsPanel();
  } catch (err) {
    console.error('[Shortcuts] Failed to update shortcut:', err);
    showToast('Failed to update shortcut: ' + err, 'error');
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save Changes';
  }
}

async function deleteShortcutWithConfirm(sc) {
  const ok = await showConfirmDialog({
    type: 'delete',
    title: 'Delete shortcut?',
    message: `Delete the shortcut "${sc.name}"? This removes it from ${[sc.desktop ? 'your Desktop' : null, sc.app_menu ? SHORTCUT_MENU_LABEL : null].filter(Boolean).join(' and ')}. The instance itself is not touched.`,
    confirmText: 'Delete Shortcut',
    isDanger: true,
  });
  if (!ok) return;
  try {
    await api.deleteShortcut(sc.id);
    console.log('[Shortcuts] Deleted shortcut', sc.id, sc.name);
    showToast('Shortcut deleted', 'success');
  } catch (err) {
    console.error('[Shortcuts] Failed to delete shortcut:', err);
    showToast('Failed to delete shortcut: ' + err, 'error');
  }
  renderShortcutsPanel();
}

async function deleteShortcutLocation(sc, key, label) {
  const otherOn = key === 'desktop' ? !!sc.app_menu : !!sc.desktop;
  if (!otherOn) { deleteShortcutWithConfirm(sc); return; }
  const desktop = key === 'desktop' ? false : !!sc.desktop;
  const appMenu = key === 'app_menu' ? false : !!sc.app_menu;
  try {
    const msg = await api.updateShortcut(sc.id, sc.name, sc.account_id || '', !!sc.offline, desktop, appMenu);
    showToast(msg || `Removed from ${label}`, 'success');
  } catch (err) {
    console.error('[Shortcuts] Failed to remove location:', err);
    showToast('Failed to update shortcut: ' + err, 'error');
  }
  renderShortcutsPanel();
}

async function toggleShortcutLocation(sc, key, btn) {
  const desktop = key === 'desktop' ? !sc.desktop : !!sc.desktop;
  const appMenu = key === 'app_menu' ? !sc.app_menu : !!sc.app_menu;
  if (!desktop && !appMenu) {
    showToast('A shortcut needs at least one location. Delete the shortcut instead.', 'error');
    return;
  }
  btn.disabled = true;
  try {
    const msg = await api.updateShortcut(sc.id, sc.name, sc.account_id || '', !!sc.offline, desktop, appMenu);
    showToast(msg || 'Shortcut updated', 'success');
  } catch (err) {
    console.error('[Shortcuts] Failed to toggle location:', err);
    showToast('Failed to update shortcut: ' + err, 'error');
  }
  renderShortcutsPanel();
}

async function renderShortcutsPanel() {
  initShortcutsPanelOnce();
  const list = document.getElementById('shortcuts-list');
  const countEl = document.getElementById('shortcuts-count-value');
  const refreshBtn = document.getElementById('btn-shortcuts-refresh');
  const refreshIcon = document.getElementById('btn-shortcuts-refresh-icon');
  if (!list || shortcutsLoading) return;

  shortcutsLoading = true;
  if (refreshIcon) refreshIcon.classList.add('is-spinning');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    shortcutsCache = await api.listShortcuts();
    if (countEl) countEl.textContent = String(shortcutsCache.length);
    list.innerHTML = '';

    if (!shortcutsCache.length) {
      const empty = document.createElement('div');
      empty.className = 'storage-empty';
      empty.textContent = 'No shortcuts yet. Select an instance and use the shortcut button to create one.';
      list.appendChild(empty);
      return;
    }

    shortcutsCache.forEach((sc, idx) => {
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      row.style.setProperty('--row-delay', (idx * 45) + 'ms');

      const iconWrap = document.createElement('div');
      iconWrap.className = 'shortcut-row-icon';
      const img = document.createElement('img');
      setInstanceIconOnImg(img, { loader: sc.loader, icon: sc.icon });
      img.alt = '';
      iconWrap.appendChild(img);

      const text = document.createElement('div');
      text.className = 'shortcut-row-text';
      const title = document.createElement('div');
      title.className = 'shortcut-row-title';
      title.textContent = sc.name;
      const sub = document.createElement('div');
      sub.className = 'shortcut-row-sub';
      sub.textContent = sc.instance_exists
        ? `${sc.instance_name}${sc.minecraft_version ? ' • ' + sc.minecraft_version : ''}`
        : `Instance "${sc.instance_id}" not found`;

      const badges = document.createElement('div');
      badges.className = 'shortcut-badges';
      const addBadge = (txt, cls) => {
        const b = document.createElement('span');
        b.className = 'shortcut-badge ' + (cls || '');
        b.textContent = txt;
        badges.appendChild(b);
      };
      if (!sc.instance_exists) addBadge('Instance missing', 'warn');
      if (sc.offline) addBadge('Offline', 'on');
      if (sc.account_id) addBadge('Fixed account', 'on');
      addBadge('ID: ' + String(sc.id).slice(-6), 'id');
      badges.lastChild.title = 'Shortcut ID: ' + sc.id;
      const locGroup = document.createElement('div');
      locGroup.className = 'shortcut-loc-group';
      const addLocLine = (label, isOn, key) => {
        const line = document.createElement('div');
        line.className = 'shortcut-loc-line' + (isOn ? '' : ' off');
        const name = document.createElement('div');
        name.className = 'shortcut-loc-name';
        name.innerHTML = `<span>${label}</span><span class="loc-state">${isOn ? 'Added' : 'Not added'}</span>`;
        const btns = document.createElement('div');
        btns.className = 'shortcut-row-actions';
        if (isOn) {
          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'about-action-btn';
          editBtn.innerHTML = '<span>Edit</span>';
          editBtn.disabled = !sc.instance_exists;
          editBtn.title = sc.instance_exists ? `Edit the ${label} shortcut` : 'The instance no longer exists — delete this shortcut';
          editBtn.addEventListener('click', () => openEditShortcutModal(sc));
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'about-action-btn shortcut-delete-btn';
          delBtn.innerHTML = '<span>Delete</span>';
          delBtn.title = `Remove the ${label} shortcut`;
          delBtn.addEventListener('click', () => deleteShortcutLocation(sc, key, label));
          btns.append(editBtn, delBtn);
        } else {
          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'about-action-btn';
          addBtn.innerHTML = '<span>Add</span>';
          addBtn.disabled = !sc.instance_exists;
          addBtn.addEventListener('click', () => toggleShortcutLocation(sc, key, addBtn));
          btns.append(addBtn);
        }
        line.append(name, btns);
        locGroup.appendChild(line);
      };
      addLocLine('Desktop', !!sc.desktop, 'desktop');
      addLocLine(SHORTCUT_MENU_LABEL, !!sc.app_menu, 'app_menu');
      text.append(title, sub, locGroup, badges);

      row.append(iconWrap, text);
      list.appendChild(row);
    });
  } catch (err) {
    console.error('[Shortcuts] Failed to load shortcuts:', err);
    list.innerHTML = '';
    const msg = document.createElement('div');
    msg.className = 'storage-empty';
    msg.textContent = 'Could not load shortcuts: ' + err;
    list.appendChild(msg);
  } finally {
    shortcutsLoading = false;
    if (refreshIcon) refreshIcon.classList.remove('is-spinning');
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

// ── Storage panel ──
// Muted, earthy palette — each folder keeps the same colour in the top bar and in its own row.
const STORAGE_COLORS = ['#7aa2c9', '#8fb996', '#d6a86a', '#c58b9b', '#9a8fc4', '#d08a6a', '#6fb3b0', '#b5b06a'];

function formatStorageBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)) + ' ' + units[i];
}

// Counts the headline number up to its value (skipped when UI animations are off).
function animateStorageTotal(el, target) {
  cancelAnimationFrame(animateStorageTotal._raf);
  const off = document.documentElement.classList.contains('no-ui-animations') ||
    (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (off || !target) { el.textContent = formatStorageBytes(target); return; }
  const start = performance.now();
  const dur = 700;
  const tick = (now) => {
    const t = Math.min((now - start) / dur, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = formatStorageBytes(Math.round(target * eased));
    if (t < 1) animateStorageTotal._raf = requestAnimationFrame(tick);
  };
  animateStorageTotal._raf = requestAnimationFrame(tick);
}

let storageLoading = false;
async function renderStoragePanel() {
  const list = document.getElementById('storage-list');
  const bar = document.getElementById('storage-bar');
  const totalEl = document.getElementById('storage-total-value');
  const refreshBtn = document.getElementById('btn-storage-refresh');
  const refreshIcon = document.getElementById('btn-storage-refresh-icon');
  if (!list || !bar || !totalEl || storageLoading) return;

  if (refreshBtn && !refreshBtn.dataset.ready) {
    refreshBtn.dataset.ready = '1';
    refreshBtn.addEventListener('click', () => renderStoragePanel());
  }

  storageLoading = true;
  if (refreshIcon) refreshIcon.classList.add('is-spinning');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const usage = await api.getStorageUsage();
    const entries = (usage.entries || []).slice().sort((a, b) => b.bytes - a.bytes);
    const total = usage.total || 0;
    const biggest = entries.length ? Math.max(entries[0].bytes, 1) : 1;
    animateStorageTotal(totalEl, total);

    bar.innerHTML = '';
    list.innerHTML = '';
    entries.forEach((e, idx) => {
      const color = STORAGE_COLORS[idx % STORAGE_COLORS.length];
      const pct = total > 0 ? (e.bytes / total) * 100 : 0;

      if (pct > 0) {
        const seg = document.createElement('div');
        seg.className = 'storage-bar-seg';
        seg.style.background = color;
        seg.style.flexGrow = String(Math.max(pct, 0.6));
        seg.style.animationDelay = (idx * 70) + 'ms';
        seg.title = `${e.label}: ${formatStorageBytes(e.bytes)}`;
        bar.appendChild(seg);
      }

      const row = document.createElement('div');
      row.className = 'storage-row';
      row.style.setProperty('--row-delay', (idx * 55) + 'ms');
      row.style.setProperty('--row-color', color);

      const text = document.createElement('div');
      text.className = 'storage-row-text';
      const head = document.createElement('div');
      head.className = 'storage-row-head';
      const title = document.createElement('span');
      title.className = 'storage-row-title';
      title.textContent = e.label;
      const size = document.createElement('span');
      size.className = 'storage-row-size';
      size.textContent = formatStorageBytes(e.bytes);
      const pctEl = document.createElement('em');
      pctEl.textContent = pct >= 0.1 ? pct.toFixed(pct >= 10 ? 0 : 1) + '%' : '';
      size.appendChild(pctEl);
      head.append(title, size);

      const track = document.createElement('div');
      track.className = 'storage-row-track';
      const fill = document.createElement('div');
      fill.className = 'storage-row-fill';
      fill.style.width = Math.max((e.bytes / biggest) * 100, e.bytes > 0 ? 1.5 : 0) + '%';
      track.appendChild(fill);

      const sub = document.createElement('div');
      sub.className = 'storage-row-sub';
      sub.textContent = e.description;
      text.append(head, track, sub);

      const actions = document.createElement('div');
      actions.className = 'storage-row-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'about-action-btn';
      openBtn.innerHTML = '<span>Open</span>';
      openBtn.addEventListener('click', () => {
        api.openStorageFolder(e.id).catch(err => showToast('Could not open folder: ' + err, 'error'));
      });
      actions.appendChild(openBtn);
      if (e.clearable) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'about-action-btn storage-clear-btn';
        clearBtn.disabled = e.bytes === 0;
        clearBtn.innerHTML = '<span>Clear</span>';
        clearBtn.addEventListener('click', async () => {
          clearBtn.disabled = true;
          try {
            const freed = await api.clearStorageItem(e.id);
            showToast(`Freed ${formatStorageBytes(freed)} from ${e.label.toLowerCase()}.`, 'success');
          } catch (err) {
            showToast('Could not clear: ' + err, 'error');
          }
          storageLoading = false;
          renderStoragePanel();
        });
        actions.appendChild(clearBtn);
      }
      row.append(text, actions);
      list.appendChild(row);
    });
    if (!entries.length) list.innerHTML = '<div class="storage-empty">Nothing to show yet.</div>';
  } catch (err) {
    list.innerHTML = '';
    const msg = document.createElement('div');
    msg.className = 'storage-empty';
    msg.textContent = 'Could not measure storage: ' + err;
    list.appendChild(msg);
  } finally {
    storageLoading = false;
    if (refreshIcon) refreshIcon.classList.remove('is-spinning');
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

// ── Settings Search Engine ──
const SETTINGS_SEARCH_CATALOG = [
  { label: 'Storage usage', keywords: 'storage disk space size usage cache clear logs java instances assets free up', section: 'storage', sectionLabel: 'Storage', targetId: 'storage-group' },
  // Appearance
  { label: 'Theme Palettes (Quick Presets)', keywords: 'theme palette preset color plate dark catppuccin nord dracula midnight', section: 'appearance', sectionLabel: 'Appearance', targetId: 'quick-palettes-container' },
  { label: 'Accent Color', keywords: 'accent color hex tint primary silver custom color picker', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-accent-hex-input' },
  { label: 'Background Base Color', keywords: 'background base color dark shade hex palette', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-hex-input' },
  { label: 'Background Style', keywords: 'background gradient theme midnight sunset forest ocean monochrome glow', section: 'appearance', sectionLabel: 'Appearance', targetId: 'bg-style-grid' },
  { label: 'Animation Style', keywords: 'animation style build plate grid pixels splash waves particles fireflies starfield stars space galaxy canvas background', section: 'appearance', sectionLabel: 'Appearance', targetId: 'bg-anim-grid' },
  { label: 'Animation Speed', keywords: 'animation speed velocity fast slow rate', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-anim-speed' },
  { label: 'Animation FPS', keywords: 'animation fps framerate 60 120 30 performance hz', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-anim-fps' },
  { label: 'Animation Intensity', keywords: 'animation intensity brightness glow opacity', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-anim-intensity' },
  { label: 'Panel Opacity', keywords: 'panel opacity transparent transparency see-through glass panels look', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-ui-opacity' },
  { label: 'Transparent UI Cards', keywords: 'transparent ui cards high performance opacity glass acrylic', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-transparency' },
  { label: 'Tint Panels with Accent & Base Color', keywords: 'panel tint menus accent base color gradient border appearance theme', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-panel-tint' },
  { label: 'Tab Switch Animation', keywords: 'tab switch page transition animation slide fade zoom rise swing swipe instances presets manage discover', section: 'appearance', sectionLabel: 'Appearance', targetId: 'tab-anim-grid' },
  { label: 'UI Animations', keywords: 'ui animations transitions slide enable disable decorative effects smooth', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-ui-animations-enable' },
  { label: 'Use Background Image', keywords: 'custom wallpaper background image photo wallpaper picture', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-use-bg-image' },
  { label: 'Background Image File', keywords: 'browse background image file wallpaper photo', section: 'appearance', sectionLabel: 'Appearance', targetId: 'btn-browse-bg-image' },
  { label: 'Background Image Fit', keywords: 'image fit cover contain stretch center tile wallpaper', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-image-fit' },
  { label: 'Background Image Dim Overlay', keywords: 'dim overlay dark brightness opacity wallpaper', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-image-dim' },
  { label: 'Background Image Brightness', keywords: 'image brightness contrast light dark wallpaper', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-bg-image-brightness' },
  { label: 'UI Font Family', keywords: 'font typography text typeface font-family noto sans system default minecraft', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-font-family' },
  { label: 'Notification Style', keywords: 'notification toast alert style look gallery modern classic minimal pill neon glass outline banner terminal', section: 'appearance', sectionLabel: 'Appearance', targetId: 'btn-browse-all-notif' },
  { label: 'Max Notifications', keywords: 'notification toast limit maximum on screen at once', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-notif-max' },
  { label: 'Notification Display Time', keywords: 'notification toast duration how long stay timeout seconds', section: 'appearance', sectionLabel: 'Appearance', targetId: 'setting-notif-duration' },

  // Behavior & Window
  { label: 'Check Mod Updates on Startup', keywords: 'mod updates check startup launch automatically notify', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-mod-updates-startup' },
  { label: 'UI Click Sounds', keywords: 'click sounds audio sfx buttons interaction feedback', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-click-sounds' },
  { label: 'Confirm Before Deleting Items', keywords: 'confirm delete destructive warning modal pop-up prompt', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-confirm-destructive' },
  { label: 'Auto-select Loader & Game Version in Discover', keywords: 'auto select filter discover instance match sync versions', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-auto-apply-instance-filters' },
  { label: 'Notify on Automatic Mod Updates', keywords: 'notify auto mod update notification alert popup toast', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-notify-auto-mod-updates' },
  { label: 'Auto Check For Launcher Updates', keywords: 'auto check launcher updates releases newer version github', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-auto-check-launcher-updates' },
  { label: 'Close Launcher When Game Starts', keywords: 'close launcher on launch game start exit hide', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-close-on-launch' },
  { label: 'Smart Close on Launch', keywords: 'smart close delay wait idle launcher game launch', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-smart-close-on-launch' },
  { label: 'Minimize Launcher While Game Is Running', keywords: 'minimize launcher launch iconify taskbar game playing', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-minimize-on-launch' },
  { label: 'When Minecraft Closes Behavior', keywords: 'game close instance exit show focus launcher quit terminate', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-on-game-close' },
  { label: 'System Tray Icon', keywords: 'system tray tray icon minimize background notification area taskbar', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-system-tray' },
  { label: 'When You Close Launcher Window', keywords: 'close window launcher tray exit hide everything quit', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-on-launcher-close' },
  { label: 'Always Hide to Tray', keywords: 'always hide to tray background running taskbar tray icon', section: 'behavior', sectionLabel: 'Behavior & Window', targetId: 'setting-always-hide-to-tray' },

  // Performance & Advanced
  { label: 'Minecraft Game Directory', keywords: 'game directory path folder custom .minecraft isolated location storage', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'setting-game-dir' },
  { label: 'Min RAM Allocation', keywords: 'min ram memory xms java megabytes mb allocation heap', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'setting-min-ram' },
  { label: 'Max RAM Allocation', keywords: 'max ram memory xmx java megabytes mb gigabytes allocation heap', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'setting-max-ram' },
  { label: 'Default Java Version', keywords: 'default java version runtime jre jdk smart detection auto pick override', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'setting-java-select' },
  { label: 'Global JVM Arguments', keywords: 'jvm args arguments flags options -XX:+UseZGC -XX:+UseG1GC garbage collector zgc heap optimization', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'setting-jvm-args' },
  { label: 'Concurrent Downloads', keywords: 'concurrent downloads parallel threads speed network bandwidth fast', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'setting-download-threads' },
  { label: 'Hidden Instances List', keywords: 'hidden instances unhide restore vanilla hidden list', section: 'performance', sectionLabel: 'Performance & Advanced', targetId: 'hidden-instances-list' },

  // Java Manager
  { label: 'Java Manager & Installed Runtimes', keywords: 'java manager installed runtimes jdk jre openjdk azul temurin zulu 8 17 21', section: 'java-manager', sectionLabel: 'Java Manager', targetId: 'java-manager-installed-list' },
  { label: 'Download Java 21', keywords: 'download java 21 lts modern minecraft 1.20.5 1.21 openjdk', section: 'java-manager', sectionLabel: 'Java Manager', targetId: 'btn-download-java-21' },
  { label: 'Download Java 17', keywords: 'download java 17 lts minecraft 1.18 1.19 1.20 openjdk', section: 'java-manager', sectionLabel: 'Java Manager', targetId: 'btn-download-java-17' },
  { label: 'Download Java 8', keywords: 'download java 8 legacy 1.8 1.12.2 1.16.5 openjdk', section: 'java-manager', sectionLabel: 'Java Manager', targetId: 'btn-download-java-8' },

  // Discord RPC
  { label: 'Enable Discord Rich Presence', keywords: 'discord rich presence rpc activity status playing game show profile', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-enable-discord-rpc' },
  { label: 'Show RPC While in Launcher', keywords: 'discord rpc launcher menu browsing browsing idle status', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-rpc-show-in-launcher' },
  { label: 'Show Instance Name on Discord', keywords: 'discord instance name rpc show playing profile', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-rpc-show-instance' },
  { label: 'Show Minecraft Version on Discord', keywords: 'discord minecraft version 1.21 fabric forge rpc status', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-rpc-show-version' },
  { label: 'Show Server IP on Discord', keywords: 'discord server ip multiplayer hostname address status', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-rpc-show-server-ip' },
  { label: 'Discord Application ID', keywords: 'discord app id custom application client id rpc asset', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-rpc-app-id' },
  { label: 'Custom Discord RPC Activity Status', keywords: 'custom discord rpc state text details subtitle description', section: 'discord-rpc', sectionLabel: 'Discord RPC', targetId: 'setting-rpc-custom-state' },

  // Privacy & Dev
  { label: 'Redact Sensitive Tokens in Logs', keywords: 'redact tokens auth bearer access secrets logs hide privacy', section: 'privacy', sectionLabel: 'Privacy & Dev', targetId: 'setting-redact-tokens' },
  { label: 'Redact Absolute Paths in Logs', keywords: 'redact absolute paths usernames home directories logs privacy', section: 'privacy', sectionLabel: 'Privacy & Dev', targetId: 'setting-redact-paths' },
  { label: 'Mask Username in Game Directory', keywords: 'mask username game directory path user redact privacy home', section: 'privacy', sectionLabel: 'Privacy & Dev', targetId: 'setting-redact-user-paths' },
  { label: 'Hide Launch Command', keywords: 'hide launch command terminal shell jvm arguments security', section: 'privacy', sectionLabel: 'Privacy & Dev', targetId: 'setting-hide-launch-command' },
  { label: 'Debug Mode', keywords: 'debug mode verbose logging developer diagnostics trace', section: 'privacy', sectionLabel: 'Privacy & Dev', targetId: 'setting-debug-mode' },
  { label: 'Open Launcher Logs Folder', keywords: 'open logs folder directory files crashlog launcher.log log viewer', section: 'privacy', sectionLabel: 'Privacy & Dev', targetId: 'btn-open-logs-folder' },

  // Experimental
  { label: 'Crash Diagnostics & Auto-Troubleshoot', keywords: 'crash diagnostics troubleshoot automatic analysis error scan fix', section: 'experimental', sectionLabel: 'Experimental', targetId: 'setting-crash-analysis' },
  { label: 'Auto Open Game Console on Launch', keywords: 'auto open console game log output window live terminal', section: 'experimental', sectionLabel: 'Experimental', targetId: 'setting-auto-open-console' },
  { label: 'Open Log When Crash', keywords: 'open log when crash terminal console error output', section: 'experimental', sectionLabel: 'Experimental', targetId: 'setting-open-log-when-crash' },
  { label: 'IP Protocol (Network)', keywords: 'network ipv4 ipv6 automatic protocol internet connection dual stack', section: 'network', sectionLabel: 'Network', targetId: 'setting-network-mode' },

  { label: 'Modrinth API Token', keywords: 'api apis modrinth token personal access key provider', section: 'apis', sectionLabel: 'APIs', targetId: 'setting-modrinth-api-token' },
  { label: 'Ely.by Client ID', keywords: 'api apis elyby ely.by client id oauth account', section: 'apis', sectionLabel: 'APIs', targetId: 'setting-elyby-client-id' },
  { label: 'Ely.by Client Secret', keywords: 'api apis elyby ely.by client secret oauth account', section: 'apis', sectionLabel: 'APIs', targetId: 'setting-elyby-client-secret' },
  { label: 'Microsoft Client ID', keywords: 'api apis microsoft azure client id sign in account', section: 'apis', sectionLabel: 'APIs', targetId: 'setting-azure-client-id' },
  { label: 'Corners', keywords: 'corners rounded radius square subtle round custom border roundness shape', section: 'appearance', sectionLabel: 'Appearance', targetId: 'corner-style-seg' },
  { label: 'CurseForge API Key', keywords: 'api apis curseforge key provider', section: 'apis', sectionLabel: 'APIs', targetId: 'setting-curseforge-api-key' },

  // About & Updates
  { label: 'Check for Launcher Updates', keywords: 'check launcher updates update zero launcher version github releases download new', section: 'about', sectionLabel: 'About & Updates', targetId: 'btn-check-launcher-updates' },
  { label: 'Open Launcher Data Folder', keywords: 'open data folder appdata .zerolauncher storage instances files config directory', section: 'about', sectionLabel: 'About & Updates', targetId: 'btn-open-app-data' },
  { label: 'Reset All Settings', keywords: 'reset all settings restore default wipe configuration options restart fresh', section: 'about', sectionLabel: 'About & Updates', targetId: 'btn-reset-settings' },
];

function initSettingsSearch() {
  const searchInput = document.getElementById('settings-search-input');
  const clearBtn = document.getElementById('settings-search-clear');
  const resultsDropdown = document.getElementById('settings-search-results');
  if (!searchInput || !resultsDropdown) return;

  const closeResults = () => {
    resultsDropdown.classList.add('hidden');
    resultsDropdown.innerHTML = '';
  };

  const performSearch = (query) => {
    const q = query.trim().toLowerCase();
    if (!q) {
      if (clearBtn) clearBtn.classList.add('hidden');
      closeResults();
      return;
    }
    if (clearBtn) clearBtn.classList.remove('hidden');

    const matches = SETTINGS_SEARCH_CATALOG.filter(item => {
      return item.label.toLowerCase().includes(q) ||
             item.sectionLabel.toLowerCase().includes(q) ||
             item.keywords.toLowerCase().includes(q);
    });

    resultsDropdown.innerHTML = '';
    if (matches.length === 0) {
      const noRes = document.createElement('div');
      noRes.className = 'settings-search-no-results';
      noRes.textContent = `No settings found for "${query}"`;
      resultsDropdown.appendChild(noRes);
    } else {
      matches.forEach(item => {
        const itemEl = document.createElement('div');
        itemEl.className = 'settings-search-result-item';

        // Highlight matching term in label
        const regex = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
        const highlightedLabel = item.label.replace(regex, '<mark>$1</mark>');

        itemEl.innerHTML = `
          <span class="settings-search-result-label">${highlightedLabel}</span>
          <span class="settings-search-result-section">${item.sectionLabel}</span>
        `;

        itemEl.addEventListener('click', () => {
          navigateToSetting(item);
          closeResults();
        });

        resultsDropdown.appendChild(itemEl);
      });
    }

    resultsDropdown.classList.remove('hidden');
  };

  searchInput.addEventListener('input', (e) => {
    performSearch(e.target.value);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeResults();
      searchInput.blur();
    } else if (e.key === 'Enter') {
      const firstItem = resultsDropdown.querySelector('.settings-search-result-item');
      if (firstItem) {
        firstItem.click();
      }
    }
  });

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      clearBtn.classList.add('hidden');
      closeResults();
      searchInput.focus();
    });
  }

  // Dismiss dropdown when clicking outside
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.settings-search-bar-wrap')) {
      closeResults();
    }
  });
}

function navigateToSetting(item) {
  // 1. Switch to the target section tab
  switchSettingsSection(item.section);

  // 2. Find and highlight target element
  setTimeout(() => {
    const targetEl = document.getElementById(item.targetId) || document.querySelector(`[data-target="${item.targetId}"]`);
    if (targetEl) {
      const container = targetEl.closest('.form-group') || targetEl.closest('.toggle-row') || targetEl.closest('.form-row') || targetEl;
      container.scrollIntoView({ behavior: document.documentElement.classList.contains('no-ui-animations') ? 'auto' : 'smooth', block: 'center' });
      container.classList.remove('setting-highlight-pulse');
      void container.offsetWidth; // trigger reflow for animation restart
      container.classList.add('setting-highlight-pulse');
      setTimeout(() => container.classList.remove('setting-highlight-pulse'), 2100);
    }
  }, 100);
}

/// Render the "Hidden Instances" list in Settings → Performance & Java —
/// every instance that's missing from the main Instances list, whether the
/// user hid it manually (currently only reachable from the vanilla-instance
/// delete-dependency warning) or it was auto-hidden for being a vanilla
/// version never installed through this launcher — each with an Unhide
/// button.
async function renderHiddenInstancesSettings() {
  const listEl = document.getElementById('hidden-instances-list');
  if (!listEl) return;

  try {
    hiddenInstancesCache = await api.getHiddenInstances();
  } catch (e) {
    console.error('Failed to load hidden instances:', e);
  }

  const allInstances = getInstances();
  const vanillaOverrides = getVanillaOverrides();
  const autoHiddenVanilla = allInstances.filter(i => {
    if (hiddenInstancesCache.includes(i.version_id)) return false; // already listed as manual
    const isVanilla = (i.loader || 'vanilla').toLowerCase() === 'vanilla';
    return isVanilla && !i.installed_at && !vanillaOverrides.includes(i.version_id);
  });

  if (!hiddenInstancesCache.length && !autoHiddenVanilla.length) {
    listEl.innerHTML = `<div class="empty-state"><span class="empty-icon">${ICON_EYE_OFF_SVG}</span><span>No hidden instances</span></div>`;
    return;
  }

  listEl.innerHTML = '';

  const makeRow = (versionId, inst, isAuto) => {
    const row = document.createElement('div');
    row.className = 'instance-card hidden-instance-card';
    const loaderStr = inst ? loaderLabel(inst.loader) : null;
    const metaBits = [loaderStr, inst && inst.minecraft_version ? inst.minecraft_version : null]
      .filter(Boolean).join(' • ');
    row.innerHTML = `
      <div class="inst-icon"><img src="${instanceIconSrc(inst || { loader: 'vanilla' })}" ${instanceIconErrAttr(inst ? inst.loader : 'vanilla')} alt="${loaderStr || 'Vanilla'}" draggable="false" /></div>
      <div class="inst-text">
        <div class="inst-name">${(inst && (inst.name || inst.version_id)) || versionId}</div>
        <div class="inst-version">${metaBits || versionId}${isAuto ? ' • auto-hidden vanilla version' : ''}</div>
      </div>
      <button type="button" class="btn-secondary btn-sm btn-unhide-instance">Unhide</button>
    `;
    row.querySelector('.btn-unhide-instance').addEventListener('click', async () => {
      try {
        addVanillaOverride(versionId);
        try {
          await api.unhideInstance(versionId);
        } catch (_) {}
        await refreshInstances();
        renderInstanceList();
        await renderHiddenInstancesSettings();
        showToast(`"${(inst && (inst.name || inst.version_id)) || versionId}" unhidden`, 'success');
      } catch (e) {
        showToast('Failed to unhide instance: ' + e, 'error');
      }
    });
    listEl.appendChild(row);
  };

  hiddenInstancesCache.forEach(versionId => {
    const inst = allInstances.find(i => i.version_id === versionId);
    makeRow(versionId, inst, false);
  });
  autoHiddenVanilla.forEach(inst => makeRow(inst.version_id, inst, true));
}

// ══════════════════════════════════════════════════════════════════
// RUNNING INSTANCES WIDGET
// ══════════════════════════════════════════════════════════════════
let runningInstancesCache = [];

function runningCount() {
  return runningInstancesCache.filter(i => i.running).length;
}

function updatePlayButtonRunningState() {
  const btn = document.getElementById('btn-play');
  if (!btn) return;
  const count = runningCount();
  // Preserve the "LAUNCHING…" label while a launch is in flight; only
  // touch the idle "PLAY" label here.
  if (btn.dataset.launching === '1') return;

  btn.classList.toggle('is-running', count > 0);
  if (count > 0) {
    btn.innerHTML = `▶ PLAY <span class="btn-play-count">${count}</span>`;
  } else {
    btn.textContent = '▶  PLAY';
  }
}

// Each running instance gets its own centered button. Clicking a button
// opens a small dropdown with two actions: "Logs" (opens the console
// window) and "Kill Instance" (force-stops the game process).
let openRiDropdownId = null;

function closeRiDropdown() {
  openRiDropdownId = null;
  document.querySelectorAll('.ri-btn.is-open, .ri-overflow-row.is-open').forEach(b => b.classList.remove('is-open'));
  document.querySelectorAll('.ri-dropdown').forEach(d => {
    d.classList.add('ri-dropdown-closing');
    d.addEventListener('animationend', () => d.remove(), { once: true });
  });
}

// Dropdown markup shared by both the per-instance "Running" pill and the
// "+N" overflow rows — same two actions, same launcher-style look, just a
// different anchor element.
function buildRiDropdownActions(inst, onClosed) {
  const dropdown = document.createElement('div');
  dropdown.className = 'ri-dropdown';
  dropdown.innerHTML = `
    <button class="ri-dropdown-item ri-dropdown-logs" type="button">
      <span class="ri-dropdown-item-icon">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none"><rect x="2" y="2.5" width="12" height="11" rx="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M4.5 6h7M4.5 8.5h7M4.5 11h4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
      </span>
      <span class="ri-dropdown-item-label">View Logs</span>
    </button>
    <button class="ri-dropdown-item ri-dropdown-kill" type="button">
      <span class="ri-dropdown-item-icon">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none"><path d="M5 5l6 6M11 5l-6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </span>
      <span class="ri-dropdown-item-label">Kill Instance</span>
    </button>
  `;

  dropdown.querySelector('.ri-dropdown-logs').addEventListener('click', (e) => {
    e.stopPropagation();
    openInstanceConsole(inst.version_id, inst.name || inst.version_id);
    onClosed();
  });
  dropdown.querySelector('.ri-dropdown-kill').addEventListener('click', async (e) => {
    e.stopPropagation();
    onClosed();
    try {
      await api.killInstance(inst.version_id);
      showToast(`Killed ${inst.name || inst.version_id}`, 'success');
    } catch (err) {
      showToast('Failed to kill instance: ' + err, 'error');
    }
    refreshRunningInstances();
  });

  return dropdown;
}

function openRiDropdown(anchorBtn, inst) {
  closeRiDropdown();
  openRiDropdownId = inst.version_id;
  anchorBtn.classList.add('is-open');
  anchorBtn.appendChild(buildRiDropdownActions(inst, closeRiDropdown));
}

// ── Overflow menu ("+N") ──
// Anchors a stacked list of the running instances that didn't fit on the
// single line — one row per instance, each opening the same launcher-style
// logs/kill dropdown as the inline pills.
let openRiOverflow = false;

function closeRiOverflowMenu() {
  openRiOverflow = false;
  closeRiDropdown();
  const moreBtn = document.querySelector('.ri-btn-more.is-open');
  if (moreBtn) moreBtn.classList.remove('is-open');
  document.querySelectorAll('.ri-overflow-menu').forEach(m => {
    m.classList.add('ri-dropdown-closing');
    m.addEventListener('animationend', () => m.remove(), { once: true });
  });
}

function openRiOverflowMenu(moreBtn, hiddenInstances) {
  closeRiDropdown();
  openRiOverflow = true;
  moreBtn.classList.add('is-open');

  const menu = document.createElement('div');
  menu.className = 'ri-overflow-menu';
  hiddenInstances.forEach(inst => {
    const row = document.createElement('div');
    row.className = 'ri-overflow-row';
    row.dataset.versionId = inst.version_id;
    row.innerHTML = `
      <span class="ri-btn-icon"><img src="${instanceIconSrc(fullInstanceFor(inst))}" ${instanceIconErrAttr(inst.loader)} alt="" draggable="false" /></span>
      <span class="ri-btn-label"><span class="ri-btn-status">Running</span> <span class="ri-btn-name">${inst.name || inst.version_id}</span></span>
      <span class="ri-btn-caret">⌄</span>
    `;
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openRiDropdownId === inst.version_id) {
        closeRiDropdown();
        return;
      }
      closeRiDropdown();
      openRiDropdownId = inst.version_id;
      row.classList.add('is-open');
      const dd = buildRiDropdownActions(inst, closeRiDropdown);
      dd.classList.add('ri-dropdown-in-overflow');
      row.appendChild(dd);
    });
    menu.appendChild(row);
  });

  moreBtn.appendChild(menu);
}

function renderRunningInstancesPanel() {
  const container = document.getElementById('ri-buttons');
  if (!container) return;

  const running = runningInstancesCache.filter(i => i.running);

  if (running.length === 0) {
    closeRiDropdown();
    closeRiOverflowMenu();
    container.innerHTML = `<span id="ri-empty-label" class="hero-empty-label">No instances launched</span>`;
    return;
  }

  const emptyLabel = document.getElementById('ri-empty-label');
  if (emptyLabel) emptyLabel.remove();

  const runningIds = new Set(running.map(i => i.version_id));

  // Remove buttons for instances that stopped, animating them out first.
  Array.from(container.querySelectorAll('.ri-btn:not(.ri-btn-more)')).forEach(child => {
    const id = child.dataset.versionId;
    if (id && !runningIds.has(id)) {
      child.classList.add('ri-btn-leaving');
      child.addEventListener('animationend', () => child.remove(), { once: true });
    }
  });

  running.forEach(inst => {
    let btn = container.querySelector(`.ri-btn[data-version-id="${CSS.escape(inst.version_id)}"]`);
    const isNew = !btn;
    if (isNew) {
      btn = document.createElement('div');
      btn.dataset.versionId = inst.version_id;
      btn.className = 'ri-btn ri-btn-entering';
      btn.addEventListener('animationend', () => btn.classList.remove('ri-btn-entering'), { once: true });
    }
    btn.dataset.name = inst.name || inst.version_id;
    btn.classList.toggle('is-open', openRiDropdownId === inst.version_id);
    btn.innerHTML = `
      <span class="ri-btn-icon"><img src="${instanceIconSrc(fullInstanceFor(inst))}" ${instanceIconErrAttr(inst.loader)} alt="" draggable="false" /></span>
      <span class="ri-btn-label"><span class="ri-btn-status">Running</span> <span class="ri-btn-name">${inst.name || inst.version_id}</span></span>
      <span class="ri-btn-caret">⌄</span>
    `;
    btn.onclick = (e) => {
      e.stopPropagation();
      if (openRiDropdownId === inst.version_id) {
        closeRiDropdown();
      } else {
        openRiDropdown(btn, inst);
      }
    };
    if (isNew) container.appendChild(btn);
  });

  if (openRiDropdownId && !running.some(i => i.version_id === openRiDropdownId)) {
    closeRiDropdown();
  }

  scheduleRiOverflowLayout();
}

// ── Single-line overflow layout ──
// The panel is one line only: every running-instance pill stays on one row
// and whatever doesn't fit collapses into a single "+N" button instead of
// wrapping or overflowing.
//
// WebKitGTK note: this used to measure each pill with getBoundingClientRect()
// in a loop, which forces a synchronous layout on every call. That's cheap on
// most engines but visibly janky on WebKitGTK's slower layout path, and it
// was firing on a ResizeObserver watching the buttons row — which can retrigger
// from incidental size changes elsewhere on the page (selecting an instance,
// the Play button changing state, etc.), not just real window resizes. Widths
// are now estimated with a <canvas> text measurement instead (no layout/reflow
// at all, since the pill font is monospace this is exact enough), and the
// layout pass only re-runs on an actual window resize (debounced) or when the
// running-instance list itself changes.
let _riMeasureCtx = null;
function measureRiPillWidth(name) {
  if (!_riMeasureCtx) _riMeasureCtx = document.createElement('canvas').getContext('2d');
  _riMeasureCtx.font = "700 12.5px 'JetBrains Mono', 'Fira Code', 'Consolas', 'Monaco', monospace";
  const nameWidth = _riMeasureCtx.measureText(name).width;
  // Fixed chrome: icon (22) + icon gap (9) + "Running" label (~52) + label gap
  // (5) + caret gap/width (~13) + horizontal padding (14+8) + a couple px slop.
  const CHROME_WIDTH = 22 + 9 + 52 + 5 + 13 + 14 + 8 + 4;
  return Math.min(140, nameWidth) + CHROME_WIDTH; // name itself clamps at 140px via CSS
}

let riOverflowRafId = null;
function scheduleRiOverflowLayout() {
  if (riOverflowRafId != null) return;
  riOverflowRafId = requestAnimationFrame(() => {
    riOverflowRafId = null;
    layoutRunningInstancesOverflow();
  });
}

function layoutRunningInstancesOverflow() {
  const container = document.getElementById('ri-buttons');
  if (!container) return;

  const existingMore = container.querySelector('.ri-btn-more');
  if (existingMore) existingMore.remove();
  if (openRiOverflow) closeRiOverflowMenu();

  const buttons = Array.from(container.querySelectorAll('.ri-btn:not(.ri-btn-more):not(.ri-btn-leaving)'));
  buttons.forEach(b => { b.style.display = ''; });
  if (buttons.length === 0) return;

  // Single unavoidable read: how much room the panel actually has. Everything
  // else below is pure arithmetic on canvas-measured (reflow-free) widths.
  const containerWidth = container.clientWidth;
  if (!containerWidth) return; // not visible/laid out yet

  const gap = 8;
  const widths = buttons.map(b => measureRiPillWidth(b.dataset.name || ''));
  const totalWidth = widths.reduce((a, w) => a + w, 0) + gap * (widths.length - 1);
  if (totalWidth <= containerWidth) return; // everything fits, nothing to collapse

  const moreBtnWidth = 52; // pill width estimate for "+N", fixed so it never needs its own measure pass
  const budget = containerWidth - moreBtnWidth - gap;

  let used = 0;
  let fitCount = 0;
  for (let i = 0; i < widths.length; i++) {
    const next = used + widths[i] + (i > 0 ? gap : 0);
    if (next > budget) break;
    used = next;
    fitCount++;
  }
  fitCount = Math.max(1, fitCount);

  const hidden = buttons.slice(fitCount);
  if (hidden.length === 0) return;
  hidden.forEach(b => { b.style.display = 'none'; });

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'ri-btn ri-btn-more';
  more.textContent = `+${hidden.length}`;
  more.title = `${hidden.length} more running instance${hidden.length === 1 ? '' : 's'}`;
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    if (openRiOverflow) {
      closeRiOverflowMenu();
      return;
    }
    const hiddenIds = new Set(hidden.map(b => b.dataset.versionId));
    const hiddenInstances = runningInstancesCache.filter(i => i.running && hiddenIds.has(i.version_id));
    openRiOverflowMenu(more, hiddenInstances);
  });
  container.appendChild(more);
}

// Only a real window resize re-runs the overflow layout — not a
// ResizeObserver on the buttons row, which used to retrigger from unrelated
// layout shifts elsewhere on the page (selecting an instance, the Play
// button relabeling itself, etc.) and caused visible lag on WebKitGTK.
let riResizeDebounceId = null;
function initRiOverflowResizeObserver() {
  if (initRiOverflowResizeObserver._bound) return;
  initRiOverflowResizeObserver._bound = true;
  window.addEventListener('resize', () => {
    clearTimeout(riResizeDebounceId);
    riResizeDebounceId = setTimeout(scheduleRiOverflowLayout, 120);
  });
}

async function refreshRunningInstances() {
  try {
    runningInstancesCache = await api.getRunningInstances();
  } catch (e) {
    console.error('Failed to load running instances', e);
  }
  renderRunningInstancesPanel();
  updatePlayButtonRunningState();
  try {
    await refreshInstances();
  } catch (e) {
    console.error('Failed to refresh instances after running-instances change', e);
  }
  const currentInst = getInstances().find(i => i.version_id === selectedInstanceId);
  const lastPlayedEl = document.getElementById('info-last-played');
  if (lastPlayedEl && currentInst) lastPlayedEl.textContent = formatLastPlayed(currentInst.last_played_at);
  updateSelectedInstancePlaytimeDisplay();
  renderPlaytimeChart();
  renderGlobalPlaytimeStats();

  // Note: this used to also pause the background canvas animation and the
  // 3D skin preview for as long as any instance was running, to save GPU.
  // That made the whole UI look frozen/dead behind the game window
  // whenever you tabbed back to the launcher — removed. Backgrounding
  // (window hidden, blurred, or a modal open) still pauses these via the
  // handlers in BG.init() and below; only the "a game happens to be
  // running" condition has been dropped.
  const settingsOpen = document.body.classList.contains('settings-modal-active');
  const skinModalOpen = !document.getElementById('skin-viewer-overlay')?.classList.contains('hidden');
  const dressingOpen = !document.getElementById('dressing-room-overlay')?.classList.contains('hidden');
  if (!document.hidden && !settingsOpen) {
    if (typeof BG !== 'undefined' && BG.resume) BG.resume();
  }
  if (!document.hidden && !skinModalOpen && !dressingOpen && skinMiniPreviewInstance) {
    skinMiniPreviewInstance.renderPaused = false;
  }
}

async function openInstanceConsole(versionId, name) {
  try {
    await api.openInstanceConsoleWindow(versionId, name);
  } catch (e) {
    showToast('Failed to open console: ' + e, 'error');
  }
}

function initRunningInstancesWidget() {
  const container = document.getElementById('ri-buttons');
  if (!container) return;

  document.addEventListener('click', (e) => {
    if (openRiOverflow && !e.target.closest('.ri-btn-more')) {
      closeRiOverflowMenu();
      return;
    }
    if (openRiDropdownId && !e.target.closest('.ri-btn') && !e.target.closest('.ri-overflow-row')) {
      closeRiDropdown();
    }
  });

  // Live updates: the backend fires this whenever an instance starts or
  // stops, so the buttons/Play button stay in sync without polling.
  // Both events usually arrive together (and several times in a row when a
  // launch fails), and each used to kick off a full refresh of its own — a
  // storm of duplicate IPC calls and re-renders that can stall a slow
  // WebView. Run at most one refresh at a time and fold everything that
  // arrives meanwhile into a single follow-up run.
  let refreshBusy = false;
  let refreshAgain = false;
  let refreshNeedsRunning = false;
  const runCoalescedRefresh = async () => {
    if (refreshBusy) { refreshAgain = true; return; }
    refreshBusy = true;
    try {
      do {
        refreshAgain = false;
        const full = refreshNeedsRunning;
        refreshNeedsRunning = false;
        try {
          if (full) {
            await refreshRunningInstances();
            playtimeAdvancementsGeneration++;
            renderGlobalPlaytimeStats();
          } else {
            await refreshInstances();
            const currentInst = getInstances().find(i => i.version_id === selectedInstanceId);
            const lastPlayedEl = document.getElementById('info-last-played');
            if (lastPlayedEl && currentInst) lastPlayedEl.textContent = formatLastPlayed(currentInst.last_played_at);
            updateSelectedInstancePlaytimeDisplay();
            renderPlaytimeChart();
            renderGlobalPlaytimeStats();
          }
        } catch (e) {
          console.error('Failed to refresh on instance change', e);
        }
        // Let the UI thread breathe (paint, input, heartbeat) between runs.
        if (refreshAgain) await new Promise(r => setTimeout(r, 150));
      } while (refreshAgain);
    } finally {
      refreshBusy = false;
    }
  };

  api.onRunningInstancesChanged(() => {
    refreshNeedsRunning = true;
    return runCoalescedRefresh();
  });

  // Live updates: instances list changed (playtime saved, launch counts, timestamps)
  api.onInstancesChanged(() => runCoalescedRefresh());

  // Live updates: the backend watches each running instance's game log and
  // fires this the instant it sees an advancement/goal/challenge line, so
  // the Game Advancements stat ticks up immediately instead of waiting for
  // the session to end and the save files to be rescanned. The eventual
  // rescan (triggered above via playtimeAdvancementsGeneration once the
  // session ends) still runs and is the source of truth — this is purely
  // for instant feedback while playing.
  api.onGameAdvancement(() => {
    const advEl = document.getElementById('playtime-stat-advancements');
    if (advEl) {
      const current = parseInt(advEl.textContent, 10);
      if (!Number.isNaN(current)) {
        advancementsFloor = Math.max(advancementsFloor, current + 1);
        advEl.textContent = String(advancementsFloor);
        persistGlobalStats();
      }
    }
  });

  initRiOverflowResizeObserver();
  refreshRunningInstances();
}

// ══════════════════════════════════════════════════════════════════
// CUSTOM SCROLLBARS — thin, auto-hiding overlay scrollbars for every
// scrollable panel. Native scrollbars are hidden globally in CSS
// (WebKitGTK's own overlay indicator largely ignores ::-webkit-scrollbar
// styling, so hiding it and drawing our own is the only way to get a
// consistent, good-looking bar on every platform). Track/thumb pairs
// live in one fixed overlay layer and are positioned via
// getBoundingClientRect, so no container needs `position: relative`.
// ══════════════════════════════════════════════════════════════════
const CustomScrollbars = {
  // Curated list of scrollable panels across the app. Anything new
  // that needs a scrollbar just needs the `custom-scroll` class.
  SELECTOR: [
    '.tab-page', '.instance-list', '.hidden-instances-list', '.ri-overflow-menu',
    '.full-palettes-grid', '.overlay-card', '.bento-modal', '.bento-tile-preset-mods',
    '.hypr-modal', '.mods-scroll-container', '.discover-scroll-area',
    '.discover-filter-body', '.discover-categories-box', '.log-viewer', '.dl-cards',
    '.hw-list', '.dl-files-list', '.apply-preset-mod-list', '.crash-body',
    '.crash-signature', '.crash-fix-mod-list', '.skin-viewer-sidebar',
    '.settings-modal-sidebar', '.settings-search-results',
    '.settings-modal-content', '.dropdown-list', '.custom-scroll',
  ].join(','),

  layer: null,
  entries: new Map(), // el -> { track, thumb, ro, hideTimer, dragging }

  init() {
    if (this.layer) return;
    this.layer = document.createElement('div');
    this.layer.id = 'custom-scrollbars-layer';
    document.body.appendChild(this.layer);

    this.scan();

    let scanQueued = false;
    this._observer = new MutationObserver(() => {
      if (scanQueued) return;
      scanQueued = true;
      requestAnimationFrame(() => { scanQueued = false; this.scan(); });
    });
    this._observer.observe(document.body, { childList: true, subtree: true });

    window.addEventListener('resize', () => this.updateAll());
  },

  scan() {
    // Drop entries whose element left the DOM.
    this.entries.forEach((entry, el) => {
      if (!el.isConnected) this.detach(el, entry);
    });
    document.querySelectorAll(this.SELECTOR).forEach(el => {
      if (el.id === 'custom-scrollbars-layer' || this.entries.has(el)) return;
      this.attach(el);
    });
  },

  attach(el) {
    const track = document.createElement('div');
    track.className = 'custom-scrollbar-track';
    const thumb = document.createElement('div');
    thumb.className = 'custom-scrollbar-thumb';
    track.appendChild(thumb);
    this.layer.appendChild(track);

    const entry = { track, thumb, hideTimer: null, dragging: false };
    this.entries.set(el, entry);

    const reveal = () => {
      track.classList.add('visible');
      if (entry.hideTimer) clearTimeout(entry.hideTimer);
      if (!entry.dragging) {
        entry.hideTimer = setTimeout(() => track.classList.remove('visible'), 900);
      }
    };

    el.addEventListener('scroll', () => { this.update(el); reveal(); }, { passive: true });
    el.addEventListener('mouseenter', reveal);
    track.addEventListener('mouseenter', reveal);

    thumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      entry.dragging = true;
      thumb.classList.add('dragging');
      if (entry.hideTimer) clearTimeout(entry.hideTimer);
      const startY = e.clientY;
      const startScrollTop = el.scrollTop;
      const trackH = track.getBoundingClientRect().height;
      const thumbH = thumb.getBoundingClientRect().height;
      const range = Math.max(1, el.scrollHeight - el.clientHeight);
      const move = (ev) => {
        const deltaY = ev.clientY - startY;
        const scrollRange = Math.max(1, trackH - thumbH);
        el.scrollTop = startScrollTop + (deltaY / scrollRange) * range;
      };
      const up = () => {
        entry.dragging = false;
        thumb.classList.remove('dragging');
        entry.hideTimer = setTimeout(() => track.classList.remove('visible'), 500);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });

    // Click on the track itself (not the thumb) jumps a page at a time.
    track.addEventListener('pointerdown', (e) => {
      if (e.target === thumb) return;
      const rect = track.getBoundingClientRect();
      const clickFrac = (e.clientY - rect.top) / Math.max(1, rect.height);
      el.scrollTop = clickFrac * (el.scrollHeight - el.clientHeight);
    });

    const ro = new ResizeObserver(() => this.update(el));
    ro.observe(el);
    entry.ro = ro;

    this.update(el);
  },

  detach(el, entry) {
    if (entry.ro) entry.ro.disconnect();
    entry.track.remove();
    this.entries.delete(el);
  },

  update(el) {
    const entry = this.entries.get(el);
    if (!entry) return;
    const { track, thumb } = entry;
    // If the element is hidden (e.g. inactive tab page, modal closed, display:none, visibility:hidden), hide its track immediately
    if (!el.isConnected || el.closest('.tab-page:not(.active)') || el.closest('.hidden')) {
      track.style.display = 'none';
      track.classList.remove('visible');
      return;
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      track.style.display = 'none';
      track.classList.remove('visible');
      return;
    }
    const rect = el.getBoundingClientRect();
    const scrollable = el.scrollHeight - el.clientHeight > 2;
    if (!scrollable || rect.width === 0 || rect.height === 0) {
      track.style.display = 'none';
      track.classList.remove('visible');
      return;
    }
    track.style.display = '';
    track.style.top = `${rect.top + 3}px`;
    track.style.left = `${rect.right - 10}px`;
    track.style.height = `${rect.height - 6}px`;

    const trackH = rect.height - 6;
    const thumbH = Math.max(24, (el.clientHeight / el.scrollHeight) * trackH);
    const maxThumbTop = trackH - thumbH;
    const scrollFrac = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
    thumb.style.height = `${thumbH}px`;
    thumb.style.top = `${scrollFrac * maxThumbTop}px`;
  },

  updateAll() {
    this.entries.forEach((_, el) => this.update(el));
  },
};

// ══════════════════════════════════════════════════════════════════
// BACKGROUND ENGINE — Complete rewrite
// ══════════════════════════════════════════════════════════════════
const BG = {
  canvas: null,
  ctx: null,
  animId: null,
  phase: 0,
  lastTime: 0,
  particles: [],
  orbs: [],

  // Set while a frame is scheduled via requestAnimationFrame, so callers
  // (resize, settings changes, visibility) know whether they need to kick
  // the loop back on or can just let the already-scheduled frame pick up
  // the change.
  _scheduled: false,

  init() {
    this.canvas = document.getElementById('bg-canvas');
    if (!this.canvas) return;
    this.ctx = this.canvas.getContext('2d', { alpha: true });
    this.resize();
    window.addEventListener('resize', () => { this.resize(); this.requestRedraw(); });
    // Pause entirely while the window is minimized/hidden/unfocused instead
    // of continuing to redraw an animation nobody can see — this is the
    // single biggest idle CPU/GPU cost the launcher had. Resume on return.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (this.animId) cancelAnimationFrame(this.animId);
        this.animId = null;
        this._scheduled = false;
        if (skinMiniPreviewInstance) skinMiniPreviewInstance.renderPaused = true;
        try { invoke('trim_memory'); } catch (_) {}
      } else {
        this.requestRedraw();
        const skinModalOpen = !document.getElementById('skin-viewer-overlay')?.classList.contains('hidden');
        const dressingOpen = !document.getElementById('dressing-room-overlay')?.classList.contains('hidden');
        if (skinMiniPreviewInstance && !skinModalOpen && !dressingOpen) {
          skinMiniPreviewInstance.renderPaused = false;
        }
      }
    });
    window.addEventListener('blur', () => {
      this.pause();
      if (skinMiniPreviewInstance) skinMiniPreviewInstance.renderPaused = true;
    });
    window.addEventListener('focus', () => {
      const settingsOpen = document.body.classList.contains('settings-modal-active');
      const skinModalOpen = !document.getElementById('skin-viewer-overlay')?.classList.contains('hidden');
      const dressingOpen = !document.getElementById('dressing-room-overlay')?.classList.contains('hidden');
      if (!settingsOpen && !document.hidden) {
        this.resume();
      }
      if (!skinModalOpen && !dressingOpen && !document.hidden && skinMiniPreviewInstance) {
        skinMiniPreviewInstance.renderPaused = false;
      }
    });
    listen('launcher-shown', () => setTimeout(() => resumeSkinViewersAfterShow(), 2000));
    this.createParticles();
    this.createOrbs();
    this.loop(0);
  },

  pause() {
    this.paused = true;
    if (this.animId) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
    this._scheduled = false;
  },

  resume() {
    this.paused = false;
    this.requestRedraw();
  },

  // Ensures a frame is scheduled without stacking duplicate rAF loops —
  // used after the loop has gone idle (static scene, or paused for
  // visibility) and something needs to be redrawn once.
  requestRedraw() {
    if (document.hidden || this.paused) return;
    if (this._scheduled) return;
    this._scheduled = true;
    this.animId = requestAnimationFrame((t) => this.loop(t));
  },

  resize() {
    if (!this.canvas) return;
    const oldW = this.canvas.width || window.innerWidth;
    const oldH = this.canvas.height || window.innerHeight;
    this.canvas.width = window.innerWidth;
    this.canvas.height = window.innerHeight;
    const newW = this.canvas.width;
    const newH = this.canvas.height;
    // Rescale particle positions to fill the new canvas area
    if (oldW > 0 && oldH > 0) {
      this.particles.forEach(p => {
        p.x = (p.x / oldW) * newW;
        p.baseX = (p.baseX / oldW) * newW;
        p.y = (p.y / oldH) * newH;
      });
    }
  },

  // Pre-rendered radial-gradient glow sprites, keyed by a cheap string of
  // their inputs. Building a canvas gradient object is one of the more
  // expensive things Canvas2D does — the old Starfield code built one from
  // scratch for every glowing star, every frame (up to ~40+ stars at
  // layer 2/3, 60x/sec). Sprites are drawn once here and then just
  // blitted with drawImage() + globalAlpha, which is dramatically cheaper
  // and is what keeps the "smoother/lighter" Starfield light on CPU/GPU.
  _glowSpriteCache: null,
  getGlowSprite(key, radius, colorStops) {
    if (!this._glowSpriteCache) this._glowSpriteCache = new Map();
    const cacheKey = `${key}|${radius}`;
    let sprite = this._glowSpriteCache.get(cacheKey);
    if (sprite) return sprite;
    const size = Math.ceil(radius * 2);
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const cctx = c.getContext('2d');
    const grd = cctx.createRadialGradient(radius, radius, 0, radius, radius, radius);
    colorStops.forEach(([stop, color]) => grd.addColorStop(stop, color));
    cctx.fillStyle = grd;
    cctx.fillRect(0, 0, size, size);
    this._glowSpriteCache.set(cacheKey, c);
    return sprite = c;
  },

  // Starfield: the same scene as the loading screen (index.html, .sl-L-stars).
  // Same seeds, positions, colours and timings, so keep the two in step.
  drawStarfield(ctx, W, H, r, g, b, speed, aBoost, timestamp) {
    const dt = this._starLast ? Math.min(100, Math.max(0, timestamp - this._starLast)) : 0;
    this._starLast = timestamp;
    const t = this._starT = (this._starT || 0) + (dt / 1000) * speed;
    const alpha = (a) => Math.min(1, a * aBoost);
    const tint = (w) => [r, g, b].map(v => Math.round(v * w + 255 * (1 - w))).join(',');
    // Ease-in-out, alternating between `from` and 1 (CSS `alternate`).
    const pulse = (period, offset, from) =>
      from + (1 - from) * (0.5 - 0.5 * Math.cos(Math.PI * (t + offset) / period));

    // Nebula: two soft ellipses, breathing.
    ctx.save();
    const breath = pulse(7, 0, 0.7);
    [[0.24, 0.30, 0.50, 0.42, 0.16], [0.80, 0.72, 0.46, 0.40, 0.11]].forEach(([x, y, rx, ry, a]) => {
      ctx.save();
      ctx.translate(W * x, H * y);
      ctx.scale(Math.max(1, W * rx), Math.max(1, H * ry));
      const grd = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      grd.addColorStop(0, `rgba(${r},${g},${b},${alpha(a * breath)})`);
      grd.addColorStop(0.7, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = grd;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    });

    // Three star layers, each drawn once and then only faded.
    const key = `${W}x${H}|${r},${g},${b}`;
    if (this._starKey !== key) {
      this._starKey = key;
      this._starLayers = [
        // count, seed, size, colour, twinkle period, offset
        [90, 7, 1, tint(0.28), 3.4, 0],
        [34, 31, 2, tint(0.28), 4.6, 1.4],
        [12, 53, 3, `${r},${g},${b}`, 5.8, 2.9],
      ].map(([n, seed, size, rgb, period, offset]) => {
        const canvas = document.createElement('canvas');
        canvas.width = W; canvas.height = H;
        const c = canvas.getContext('2d');
        let x = seed;
        const rnd = () => (x = (x * 16807) % 2147483647) / 2147483647;
        for (let i = 0; i < n; i++) {
          const sx = rnd() * W, sy = rnd() * H;
          c.fillStyle = `rgba(${rgb},${Math.round(35 + rnd() * 60) / 100})`;
          c.beginPath();
          c.arc(sx + size / 2, sy + size / 2, size / 2, 0, Math.PI * 2);
          c.fill();
        }
        return { canvas, period, offset };
      });
    }
    this._starLayers.forEach(l => {
      ctx.globalAlpha = alpha(pulse(l.period, l.offset, 0.4));
      ctx.drawImage(l.canvas, 0, 0);
    });

    // Three shooting stars on a 7.5s loop.
    [[0.08, 0.14, 1], [0.52, 0.08, 4.2], [0.28, 0.36, 6.4]].forEach(([x, y, delay]) => {
      if (t < delay) return;
      const k = ((t - delay) % 7.5) / 7.5;
      if (k >= 0.1) return;
      ctx.save();
      ctx.globalAlpha = alpha(k < 0.02 ? k / 0.02 : (0.1 - k) / 0.08);
      ctx.translate(W * x + 65, H * y + 1);
      ctx.rotate(24 * Math.PI / 180);
      ctx.translate((k / 0.1) * 300 - 65, -1);
      const grd = ctx.createLinearGradient(0, 0, 130, 0);
      grd.addColorStop(0, `rgba(${tint(0.55)},0)`);
      grd.addColorStop(1, `rgb(${tint(0.55)})`);
      ctx.fillStyle = grd;
      ctx.fillRect(0, 0, 130, 2);
      ctx.restore();
    });
    ctx.restore();
  },

  // Build Plate: the splash screen's grid and rising pixels, with three depth
  // layers, pixel trails, grid blocks that light up and a breathing floor glow.
  drawBuildPlate(ctx, W, H, r, g, b, speed, aBoost) {
    const CELL = 32;
    // Same centring as the splash grid (background-position: center).
    const ox = Math.round((W % CELL) / 2), oy = Math.round((H % CELL) / 2);
    const rgba = (a) => `rgba(${r},${g},${b},${Math.min(1, a * aBoost)})`;

    if (!this._plate) this._plate = { pixels: [], cells: [], t: 0, w: 0, h: 0, grid: null, key: '' };
    const p = this._plate;
    p.t += speed;

    // Grid lines only change with size or intensity, so draw them once.
    const key = `${W}x${H}|${aBoost}`;
    if (p.key !== key) {
      p.key = key;
      p.grid = p.grid || document.createElement('canvas');
      p.grid.width = W; p.grid.height = H;
      const g2 = p.grid.getContext('2d');
      g2.fillStyle = `rgba(255,255,255,${Math.min(0.12, 0.035 * aBoost)})`;
      for (let x = ox; x < W; x += CELL) g2.fillRect(x, 0, 1, H);
      for (let y = oy; y < H; y += CELL) g2.fillRect(0, y, W, 1);
    }

    if (p.w !== W || p.h !== H) {
      p.w = W; p.h = H;
      const count = IS_WEBKIT_GTK ? 40 : 70;
      p.pixels = Array.from({ length: count }, (_, i) => {
        const depth = i % 3; // 0 far, 1 mid, 2 near
        return {
          x: Math.random() * W,
          y: Math.random() * H,
          size: 2 + depth,
          vy: 0.18 + depth * 0.2 + Math.random() * 0.15,
          alpha: 0.3 + depth * 0.22,
          phase: Math.random() * Math.PI * 2,
        };
      });
      p.cells = [];
    }

    // Floor glow, slowly breathing.
    const breath = 0.85 + 0.15 * Math.sin(p.t * 0.012);
    ctx.save();
    ctx.translate(W / 2, H);
    ctx.scale(1, 0.45);
    const rad = Math.max(1, W * 0.6);
    const floor = ctx.createRadialGradient(0, 0, 0, 0, 0, rad);
    floor.addColorStop(0, rgba(0.22 * breath));
    floor.addColorStop(1, rgba(0));
    ctx.fillStyle = floor;
    ctx.fillRect(-rad, -rad, rad * 2, rad);
    ctx.restore();

    ctx.drawImage(p.grid, 0, 0);

    // Blocks lighting up on the grid, mostly in the lower half.
    if (p.cells.length < 9 && Math.random() < 0.035 * speed) {
      const cols = Math.ceil((W - ox) / CELL), rows = Math.ceil((H - oy) / CELL);
      p.cells.push({
        x: ox + Math.floor(Math.random() * cols) * CELL,
        y: oy + Math.floor((0.3 + Math.random() * 0.65) * (rows - 1)) * CELL,
        life: 0,
      });
    }
    for (let i = p.cells.length - 1; i >= 0; i--) {
      const c = p.cells[i];
      c.life += 0.006 * speed;
      if (c.life >= 1) { p.cells.splice(i, 1); continue; }
      const a = Math.sin(c.life * Math.PI);
      ctx.fillStyle = rgba(0.16 * a);
      ctx.fillRect(c.x + 1, c.y + 1, CELL - 1, CELL - 1);
      ctx.strokeStyle = rgba(0.55 * a);
      ctx.lineWidth = 1;
      ctx.strokeRect(c.x + 0.5, c.y + 0.5, CELL, CELL);
    }

    // Square pixels with short trails, fading out near the top.
    const light = (v) => Math.round(v + (255 - v) * 0.45);
    const color = `rgb(${light(r)},${light(g)},${light(b)})`;
    ctx.fillStyle = color;
    p.pixels.forEach(px => {
      px.y -= px.vy * speed;
      px.phase += 0.01 * speed;
      if (px.y < -20) { px.y = H + 10; px.x = Math.random() * W; }
      const fade = Math.max(0, Math.min(1, px.y / (H * 0.45), (H - px.y) / 60));
      const a = Math.min(1, px.alpha * fade * aBoost);
      const x = Math.round(px.x + Math.sin(px.phase) * 8), y = Math.round(px.y);
      ctx.globalAlpha = a;
      ctx.fillRect(x, y, px.size, px.size);
      for (let k = 1; k <= 3; k++) {
        ctx.globalAlpha = a * (0.3 / k);
        ctx.fillRect(x, y + k * (px.size + 2), px.size, px.size);
      }
    });
    ctx.globalAlpha = 1;
  },

  createParticles() {
    this.particles = [];
    for (let i = 0; i < 40; i++) {
      this.particles.push({
        x: Math.random() * window.innerWidth,
        y: Math.random() * window.innerHeight,
        baseX: Math.random() * window.innerWidth,
        size: 1.2 + Math.random() * 3.8,
        alpha: Math.random() * 0.5,
        alphaDir: (Math.random() * 0.008 + 0.002) * (Math.random() > 0.5 ? 1 : -1),
        vy: 0.12 + Math.random() * 0.35,
        driftX: (Math.random() - 0.5) * 0.25,
        swayPhase: Math.random() * Math.PI * 2,
        swaySpeed: 0.008 + Math.random() * 0.018,
        swayAmp: 10 + Math.random() * 22,
      });
    }
  },

  createOrbs() {
    // Reused for both 'Orbs' (legacy) and 'Aurora' band data.
    // Three bands evenly spread vertically with staggered phases.
    this.orbs = [
      { xFrac: 0.5, yFrac: 0.25, radius: 160, phase: 0,                    speed: 0.18 },
      { xFrac: 0.5, yFrac: 0.55, radius: 180, phase: Math.PI * 0.66,       speed: 0.13 },
      { xFrac: 0.5, yFrac: 0.78, radius: 140, phase: Math.PI * 1.33,       speed: 0.22 },
    ];
  },

  hexToRgb(hex) {
    hex = (hex || '#10b981').replace('#', '');
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    return [
      parseInt(hex.substring(0, 2), 16) || 0,
      parseInt(hex.substring(2, 4), 16) || 0,
      parseInt(hex.substring(4, 6), 16) || 0,
    ];
  },

  getChromaColor(timestamp) {
    const s = settings || {};
    const speed = s.chroma_speed || 5;
    const brightness = (s.chroma_brightness ?? 100) / 100;
    const palette = s.chroma_palette || 'Rainbow';

    const t = (timestamp * 0.0002 * speed) % 1;

    let r = 0, g = 0, b = 0;

    if (palette === 'Neon') {
      // Cyan -> Pink -> Purple -> Cyan
      const h = (t * 3) % 3;
      if (h < 1) { r = Math.round(255 * h); g = 240; b = 255; }
      else if (h < 2) { r = 255; g = Math.round(240 * (2 - h)); b = 255; }
      else { r = Math.round(255 * (3 - h)); g = 0; b = 255; }
    } else if (palette === 'Cyber') {
      // Yellow -> Magenta -> Cyan
      const h = (t * 3) % 3;
      if (h < 1) { r = 255; g = Math.round(255 * (1 - h)); b = Math.round(255 * h); }
      else if (h < 2) { r = Math.round(255 * (2 - h)); g = Math.round(255 * (h - 1)); b = 255; }
      else { r = Math.round(255 * (h - 2)); g = 255; b = Math.round(255 * (3 - h)); }
    } else if (palette === 'Fire') {
      // Red -> Orange -> Blue
      const h = (t * 3) % 3;
      if (h < 1) { r = 255; g = Math.round(140 * h); b = 0; }
      else if (h < 2) { r = Math.round(255 * (2 - h)); g = Math.round(140 * (2 - h)); b = Math.round(255 * (h - 1)); }
      else { r = Math.round(255 * (h - 2)); g = 0; b = Math.round(255 * (3 - h)); }
    } else if (palette === 'Pastel') {
      // Soft Pastel HSL
      const hue = t * 360;
      const rgb = hslToRgb(hue / 360, 0.7, 0.75);
      r = rgb[0]; g = rgb[1]; b = rgb[2];
    } else {
      // Rainbow HSL
      const hue = t * 360;
      const rgb = hslToRgb(hue / 360, 1.0, 0.5);
      r = rgb[0]; g = rgb[1]; b = rgb[2];
    }

    r = Math.round(r * brightness);
    g = Math.round(g * brightness);
    b = Math.round(b * brightness);

    return [r, g, b];
  },

  loop(timestamp) {
    this._scheduled = false;
    const s = settings || {};
    const enabled = true;
    let ctx = this.ctx;
    const canvas = this.canvas;

    if (!ctx || !canvas) {
      this.requestRedraw();
      return;
    }

    // FPS throttle
    // While the Settings window is open the animation is mostly hidden behind
    // it, so cap it — frees the main thread for scrolling / dragging sliders.
    const settingsOpen = document.body.classList.contains('settings-modal-active');
    const targetFps = settingsOpen ? Math.min(s.background_animation_fps || 60, 20) : (s.background_animation_fps || 60);
    const interval = 1000 / targetFps;
    if (this.lastTime) {
      const dt = timestamp - this.lastTime;
      if (dt < interval) {
        this._scheduled = true;
        this.animId = requestAnimationFrame((t) => this.loop(t));
        return;
      }
    }
    this.lastTime = timestamp;

    // Nothing on screen actually moves this frame (animation disabled, or
    // the "Nothing" animation style) — draw it once and stop rescheduling
    // instead of clearing + repainting a static gradient at 60fps forever.
    // Matches the same condition the "Animations" block below uses to
    // decide whether it draws anything. requestRedraw() wakes the loop back
    // up the moment anything relevant changes (resize, theme/settings, tab
    // regaining focus).
    const isStaticFrame = !enabled || (s.background_animation_style || 'Build Plate') === 'Nothing';

    const W = canvas.width;
    const H = canvas.height;

    let r = 16, g = 185, b = 129;
    if (s.enable_chroma) {
      const chromaRgb = this.getChromaColor(timestamp);
      r = chromaRgb[0]; g = chromaRgb[1]; b = chromaRgb[2];
      const hexStr = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
      const root = document.documentElement;
      root.style.setProperty('--accent', hexStr);
      root.style.setProperty('--accent-dim', `rgba(${r}, ${g}, ${b}, 0.15)`);
      root.style.setProperty('--accent-glow', `rgba(${r}, ${g}, ${b}, 0.35)`);
    } else {
      const accent = currentAccentColor();
      const rgb = this.hexToRgb(accent);
      r = rgb[0]; g = rgb[1]; b = rgb[2];
    }

    const bgStyle = s.background_style || 'Default';
    // "Starfield Drift (Lightweight)" was removed as a distinct style; any
    // settings saved with the old value fall back to the main "Starfield".
    const rawAnimStyle = s.background_animation_style || 'Build Plate';
    const animStyle = rawAnimStyle === 'Starfield Drift' ? 'Starfield' : rawAnimStyle;
    const speed = s.background_animation_speed || 1.0;
    // "Nothing" is a flat, single-color background — no gradient — dark
    // gray. It only applies when there's no custom image background (that
    // already has its own flat base and takes priority).
    const isNothing = bgStyle === 'Nothing' && !s.use_background_image;
    const imageBgBoost = s.use_background_image ? 3.2 : 1;
    const intensity = s.background_animation_intensity ?? 1.0;
    const aBoost = imageBgBoost * intensity;

    // While the Dressing Room is open, the same animation code draws onto the
    // room's own canvas, on top of the room's solid background.
    const room = document.querySelector('#dressing-room-overlay.dr-open');
    if (room) {
      let fx = room.querySelector(':scope > .dressing-room-fx');
      if (!fx) {
        fx = document.createElement('canvas');
        fx.className = 'dressing-room-fx';
        room.prepend(fx);
      }
      if (fx.width !== W || fx.height !== H) { fx.width = W; fx.height = H; }
      ctx = fx.getContext('2d');
    }

    // ── Clear Canvas ──
    ctx.clearRect(0, 0, W, H);

    if (!s.use_background_image) {
      // The base gradient + glow(s) only actually change when size, accent
      // color, or background style change — not every frame. They were
      // being rebuilt from scratch (1 linear + up to 2 radial gradients,
      // each requiring color-stop math and a full-canvas fill) on every
      // single animation frame even though the result was pixel-identical
      // to the previous one nearly all the time. Now that static layer is
      // rendered once into an offscreen canvas and just blitted with
      // drawImage() — a plain pixel copy — until something it actually
      // depends on changes. Same pixels on screen, far less canvas work
      // per frame while an animation (Waves/Orbs/Fireflies/Particles) is
      // running.
      const baseColor = (s && s.bg_color) || '#0a0a0f';
      const staticKey = `${W}x${H}|${r},${g},${b}|${bgStyle}|${aBoost}|${isNothing}|${baseColor}|${animStyle}`;
      if (this._staticKey !== staticKey) {
        this._staticKey = staticKey;
        if (!this._staticCanvas) this._staticCanvas = document.createElement('canvas');
        const sc = this._staticCanvas;
        if (sc.width !== W || sc.height !== H) { sc.width = W; sc.height = H; }
        const sctx = sc.getContext('2d');
        sctx.clearRect(0, 0, W, H);

        if (isNothing) {
          // Flat solid fill, no gradient at all.
          sctx.fillStyle = baseColor;
          sctx.fillRect(0, 0, W, H);
        } else {
          // ── Base gradient ──
          const darkerColor = darkenColor(baseColor, 0.4);
          const grad = sctx.createLinearGradient(0, 0, 0, H);
          grad.addColorStop(0, baseColor);
          grad.addColorStop(1, darkerColor);
          // Starfield uses the loading screen's deep-space base (5% accent).
          const space = [[r, 5], [g, 6], [b, 11]].map(([c, n]) => Math.round(c * 0.05 + n * 0.95));
          sctx.fillStyle = animStyle === 'Starfield' ? `rgb(${space.join(',')})` : grad;
          sctx.fillRect(0, 0, W, H);

          // ── Background style glows ──
          let glows = [[0.18, -0.05, 0.9, 0.18]];
          if (bgStyle === 'Midnight') glows = [[0.82, 1.05, 0.8, 0.21]];
          else if (bgStyle === 'Sunset') glows = [[0.05, 0.15, 0.7, 0.22], [0.95, 0.85, 0.7, 0.16]];
          else if (bgStyle === 'Forest') glows = [[0.5, 1.0, 1.1, 0.19]];
          else if (bgStyle === 'Ocean') glows = [[0.5, -0.1, 1.3, 0.18]];
          else if (bgStyle === 'Monochrome') glows = [];
          else if (bgStyle === 'Nothing') glows = [];
          else if (bgStyle === 'Accent Glow') glows = [[0.5, 0.4, 1.4, 0.32]];

          glows.forEach(([xr, yr, rr, a]) => {
            const cx = W * xr, cy = H * yr;
            const rad = Math.max(W, H) * rr * 0.6;
            const rg = sctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
            rg.addColorStop(0, `rgba(${r},${g},${b},${Math.min(1, a * aBoost)})`);
            rg.addColorStop(1, `rgba(${r},${g},${b},0)`);
            sctx.fillStyle = rg;
            sctx.fillRect(0, 0, W, H);
          });
        }
      }
      if (!room) ctx.drawImage(this._staticCanvas, 0, 0);
    }

    // ── Animations ──
    if (enabled && animStyle !== 'Nothing') {
      this.phase += 0.015 * speed;

      if (animStyle === 'Waves') {
        ctx.save();
        for (let i = 0; i < 3; i++) {
          ctx.beginPath();
          const off = this.phase + i * 1.5;
          ctx.moveTo(0, H);
          for (let x = 0; x <= W; x += 20) {
            const y = H * (0.62 + i * 0.09) + Math.sin(x * 0.003 + off) * 45 + Math.cos(x * 0.001 + off) * 25;
            ctx.lineTo(x, y);
          }
          ctx.lineTo(W, H);
          ctx.closePath();
          ctx.fillStyle = `rgba(${r},${g},${b},${Math.min(1, (0.025 + i * 0.018) * aBoost)})`;
          ctx.fill();
        }
        ctx.restore();


      } else if (animStyle === 'Fireflies') {
        // Draw soft glow halos for a dreamy firefly effect
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        this.particles.forEach(p => {
          p.swayPhase += p.swaySpeed * speed;
          p.baseX += p.driftX * 0.15 * speed;
          p.x = p.baseX + Math.sin(p.swayPhase) * p.swayAmp;
          p.y += Math.cos(p.swayPhase * 0.5) * 0.25 * speed;
          // Organic pulsing
          const pulse = 0.5 + 0.5 * Math.sin(p.swayPhase * 1.3 + p.size);
          p.alpha += p.alphaDir * speed * 0.7;
          if (p.alpha > 0.9 || p.alpha < 0.03) p.alphaDir = -p.alphaDir;
          const a = Math.max(0, p.alpha * pulse);
          if (p.x < -30 || p.x > W + 30 || p.y < -30 || p.y > H + 30) {
            p.baseX = p.x = Math.random() * W;
            p.y = Math.random() * H;
            p.alpha = 0.05;
          }
          // Outer soft glow
          const glowRadius = p.size * 10;
          const grd = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glowRadius);
          grd.addColorStop(0, `rgba(${r},${g},${b},${Math.min(1, a * 0.6 * aBoost)})`);
          grd.addColorStop(0.3, `rgba(${r},${g},${b},${Math.min(1, a * 0.2 * aBoost)})`);
          grd.addColorStop(1, `rgba(${r},${g},${b},0)`);
          ctx.fillStyle = grd;
          ctx.fillRect(p.x - glowRadius, p.y - glowRadius, glowRadius * 2, glowRadius * 2);
          // Bright core
          const coreRadius = p.size * 0.8;
          const core = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, coreRadius);
          core.addColorStop(0, `rgba(255,255,255,${Math.min(1, a * 0.9 * aBoost)})`);
          core.addColorStop(1, `rgba(${r},${g},${b},0)`);
          ctx.fillStyle = core;
          ctx.fillRect(p.x - coreRadius, p.y - coreRadius, coreRadius * 2, coreRadius * 2);
        });
        ctx.restore();

      } else if (animStyle === 'Starfield') {
        this.drawStarfield(ctx, W, H, r, g, b, speed, aBoost, timestamp);

      } else if (animStyle === 'Build Plate') {
        this.drawBuildPlate(ctx, W, H, r, g, b, speed, aBoost);

      } else {
        // Particles (float up) with glow and constellation lines
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        // Update positions first
        this.particles.forEach(p => {
          p.y -= p.vy * speed;
          p.swayPhase += p.swaySpeed * speed;
          p.baseX += p.driftX * 0.1 * speed;
          p.x = p.baseX + Math.sin(p.swayPhase) * p.swayAmp;
          p.alpha += p.alphaDir * speed;
          if (p.alpha > 0.7) p.alphaDir = -Math.abs(p.alphaDir);
          if (p.y < -10 || p.alpha < 0) {
            p.baseX = p.x = Math.random() * W;
            p.y = H + 10;
            p.alpha = 0.05;
            p.alphaDir = Math.abs(p.alphaDir);
          }
        });
        // Draw faint constellation lines between nearby particles
        const maxDist = 110;
        for (let i = 0; i < this.particles.length; i++) {
          const a = this.particles[i];
          if (a.alpha < 0.05) continue;
          for (let j = i + 1; j < this.particles.length; j++) {
            const b = this.particles[j];
            if (b.alpha < 0.05) continue;
            const dx = a.x - b.x, dy = a.y - b.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < maxDist) {
              const lineAlpha = (1 - dist / maxDist) * Math.min(a.alpha, b.alpha) * 0.35 * aBoost;
              ctx.beginPath();
              ctx.moveTo(a.x, a.y);
              ctx.lineTo(b.x, b.y);
              ctx.strokeStyle = `rgba(${r},${g},${b},${Math.min(1, lineAlpha)})`;
              ctx.lineWidth = 0.6;
              ctx.stroke();
            }
          }
        }
        // Draw glowing particles
        this.particles.forEach(p => {
          const a = Math.max(0, p.alpha);
          // Soft glow
          const glowR = p.size * 5;
          const grd = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glowR);
          grd.addColorStop(0, `rgba(${r},${g},${b},${Math.min(1, a * 0.5 * aBoost)})`);
          grd.addColorStop(1, `rgba(${r},${g},${b},0)`);
          ctx.fillStyle = grd;
          ctx.fillRect(p.x - glowR, p.y - glowR, glowR * 2, glowR * 2);
          // Bright core dot
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size * 0.6, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(255,255,255,${Math.min(1, a * 0.8 * aBoost)})`;
          ctx.fill();
        });
        ctx.restore();
      }
    }

    if (!isStaticFrame) {
      this._scheduled = true;
      this.animId = requestAnimationFrame((t) => this.loop(t));
    }
  },

  // ── Background Image Support ──
  applyBackgroundImage() {
    const s = settings || {};
    const imgLayer = document.getElementById('bg-image-layer');
    const tintLayer = document.getElementById('bg-overlay-tint');
    const dimLayer = document.getElementById('bg-overlay-dim');
    const vigLayer = document.getElementById('bg-overlay-vignette');

    const active = !!(s.use_background_image && s.background_image_path);
    const clamp = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
    const brightness = clamp(s.background_image_brightness, 50, 150, 100);
    const dim = clamp(s.background_image_dim, 0, 100, 35);

    if (imgLayer) {
      if (active) {
        const imgPath = s.background_image_path;
        const f = BG_FIT_CSS[s.background_image_fit] || BG_FIT_CSS.Cover;
        const showUrl = (u) => { imgLayer.style.backgroundImage = `url("${u}")`; imgLayer.style.opacity = '1'; };
        const quick = cachedBgUrl(imgPath);
        if (quick) showUrl(quick); else imgLayer.style.opacity = '0';
        imgLayer.style.backgroundSize = f.size;
        imgLayer.style.backgroundRepeat = f.repeat;
        imgLayer.style.backgroundPosition = f.pos;
        imgLayer.style.filter = `brightness(${brightness}%)`;
        imgLayer.style.transform = 'none';
        // If the file is truly gone, fall back to the normal animated
        // background instead of showing a black/empty window.
        resolveBgImage(imgPath).then(u => {
          if (!settings || settings.background_image_path !== imgPath) return;
          if (u) {
            showUrl(u);
          } else {
            imgLayer.style.opacity = '0';
            if (dimLayer) dimLayer.style.opacity = '0';
            if (vigLayer) vigLayer.style.opacity = '0';
            if (tintLayer) tintLayer.style.opacity = '0';
          }
        });
      } else {
        imgLayer.style.backgroundImage = 'none';
        imgLayer.style.opacity = '0';
      }
    }

    if (tintLayer) tintLayer.style.opacity = (active && s.background_image_tint) ? '0.28' : '0';
    if (dimLayer) dimLayer.style.opacity = active ? (dim / 100).toString() : '0';
    if (vigLayer) vigLayer.style.opacity = (active && s.background_image_vignette) ? '1' : '0';

    // Every settings/theme change routes through here, so this is the one
    // place that needs to nudge the canvas loop awake if it had gone idle
    // (static scene) — otherwise a color/style change made while animation
    // is "Nothing" wouldn't repaint until something else woke it up.
    this.requestRedraw();
  },
};


// ══════════════════════════════════════════════════════════════════
// WINDOW BEHAVIOR SETTINGS
// ══════════════════════════════════════════════════════════════════

// The "On Launcher Close" select and "Always hide to tray" toggle only
// mean anything when the tray icon itself is enabled — hide them
// otherwise instead of leaving controls on screen that silently do
// nothing.
function updateWindowBehaviorRowVisibility() {
  const trayEnabled = document.getElementById('setting-system-tray').checked;
  const closeRow = document.getElementById('setting-on-launcher-close-row');
  const alwaysRow = document.getElementById('setting-always-hide-to-tray-row');
  if (closeRow) closeRow.classList.toggle('hidden', !trayEnabled);
  if (alwaysRow) alwaysRow.classList.toggle('hidden', !trayEnabled);
}

// "Make it smart" is a sub-option of "Close launcher when game starts" —
// it only means anything (and can only be turned on) while that parent
// toggle is on, so lock it whenever the parent is off.
function updateSmartCloseRowEnabled() {
  const parentEl = document.getElementById('setting-close-on-launch');
  const smartRow = document.getElementById('setting-smart-close-row');
  const smartEl = document.getElementById('setting-smart-close-on-launch');
  if (!parentEl || !smartRow || !smartEl) return;
  const enabled = parentEl.checked;
  smartRow.classList.toggle('disabled', !enabled);
  smartEl.disabled = !enabled;
}

function initWindowBehaviorSettings() {
  const trayEl = document.getElementById('setting-system-tray');
  if (trayEl) {
    trayEl.addEventListener('change', () => {
      updateWindowBehaviorRowVisibility();
      saveSettingsNow();
    });
  }
  const onGameCloseEl = document.getElementById('setting-on-game-close');
  if (onGameCloseEl) onGameCloseEl.addEventListener('change', saveSettingsNow);
  const onLauncherCloseEl = document.getElementById('setting-on-launcher-close');
  if (onLauncherCloseEl) onLauncherCloseEl.addEventListener('change', saveSettingsNow);
  const alwaysHideEl = document.getElementById('setting-always-hide-to-tray');
  if (alwaysHideEl) alwaysHideEl.addEventListener('change', saveSettingsNow);
  const closeOnLaunchEl = document.getElementById('setting-close-on-launch');
  if (closeOnLaunchEl) {
    closeOnLaunchEl.addEventListener('change', () => {
      updateSmartCloseRowEnabled();
      saveSettingsNow();
    });
  }
  const smartCloseEl = document.getElementById('setting-smart-close-on-launch');
  if (smartCloseEl) smartCloseEl.addEventListener('change', saveSettingsNow);
}

// ══════════════════════════════════════════════════════════════════
// FIRST-TIME SETUP WIZARD
// ══════════════════════════════════════════════════════════════════
// ── Username filter ────────────────────────────────────────────────
// Best-effort block for names Mojang/servers would reject as offensive.
// Mojang's real list isn't public, so this covers the obvious slurs and
// profanity, including common leetspeak and separator tricks. Longer terms
// match anywhere in the name; short/ambiguous ones only match as a whole
// word, so innocent names ("grape", "Essex", "Scunthorpe"-style) pass.
const BAD_NAME_SUBSTRINGS = [
  'nigger', 'nigga', 'faggot', 'retard', 'tranny', 'wetback', 'beaner', 'cunt',
  'fuck', 'shit', 'bitch', 'whore', 'slut', 'bastard', 'asshole', 'dickhead',
  'cocksucker', 'motherfucker', 'bullshit', 'jizz', 'blowjob', 'handjob',
  'pedophile', 'paedo', 'molest', 'nazi', 'hitler', 'kkk', 'cumshot',
  'dildo', 'milf', 'hentai', 'porn',
];
const BAD_NAME_WORDS = new Set([
  'ass', 'cum', 'sex', 'rape', 'raped', 'rapist', 'spic', 'kike', 'gook', 'chink', 'fag',
  'dick', 'cock', 'tit', 'tits', 'anal', 'pussy', 'penis', 'vagina', 'nude',
  'nudes', 'hoe', 'thot', 'coon', 'paki', 'pedo', 'dyke', 'homo', 'twat', 'wank',
  'piss', 'damn', 'crap', 'nsfw', 'xxx', 'sperm', 'incest', 'suicide',
]);
const LEET_MAP = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '@': 'a', '$': 's', '!': 'i', '+': 't' };

function isUsernameInappropriate(name) {
  const raw = String(name || '');
  const deLeet = t => t.toLowerCase().replace(/[01345789@$!+]/g, c => LEET_MAP[c]);
  // Whole string with separators removed: catches "f_u_c_k", "sh1t", "n1gg3r".
  const squashed = deLeet(raw).replace(/[^a-z]/g, '').replace(/scunthorpe/g, '');
  if (BAD_NAME_SUBSTRINGS.some(w => squashed.includes(w))) return true;
  if (BAD_NAME_WORDS.has(squashed)) return true;
  // Word-level: split on separators, digits and camelCase boundaries.
  const tokens = raw.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+|_+/).filter(Boolean);
  for (const t of tokens) {
    const a = t.toLowerCase().replace(/[0-9]+$/g, '');
    if (BAD_NAME_WORDS.has(a) || BAD_NAME_WORDS.has(deLeet(t).replace(/[^a-z]/g, ''))) return true;
  }
  return false;
}

const WZ_STEPS = 4;
const WZ_BG_STYLES = ['Default', 'Midnight', 'Sunset', 'Forest', 'Ocean', 'Monochrome', 'Accent Glow', 'Nothing'];
const WZ_BG_STYLE_LABELS = { 'Nothing': 'Flat' };
const WZ_ANIMS = ['Starfield', 'Waves', 'Particles', 'Fireflies', 'Build Plate', 'Nothing'];
const WZ_ANIM_LABELS = { 'Nothing': 'None' };
const WZ_USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

let currentSetupStep = 1;
let setupDeviceFlow = null;
let wzBusy = false;
let wzAccountCount = 0;

function wzMotionOn() {
  return !document.documentElement.classList.contains('no-ui-animations')
    && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

// Picks a readable foreground for text/icons sitting on the accent color.
function wzOnAccent(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#0b0b0f';
  const n = parseInt(m[1], 16);
  const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.35 ? '#0b0b0f' : '#ffffff';
}

function wzEsc(s) { return typeof escapeHtml === 'function' ? escapeHtml(String(s)) : String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

// ── Appearance sync (called from applyThemeFromSettings and on every change) ──
function wzSyncAppearance() {
  const sheet = document.getElementById('wz-sheet');
  if (!sheet || !settings) return;
  const accent = currentAccentColor();
  const bg = (settings.bg_color || '#0A0A0F');
  sheet.style.setProperty('--wz-on-accent', wzOnAccent(accent));

  const pv = document.getElementById('wz-preview');
  if (pv) {
    pv.style.setProperty('--pv-accent', accent);
    pv.style.setProperty('--pv-bg', bg);
    pv.style.setProperty('--pv-on', wzOnAccent(accent));
  }
  const set = (id, v) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.value = v.toUpperCase(); };
  set('setup-accent-hex-input', accent);
  set('setup-bg-hex-input', bg);
  const ap = document.getElementById('setup-accent-preview'); if (ap) ap.style.background = accent;
  const bp = document.getElementById('setup-bg-color-preview'); if (bp) bp.style.background = bg;

  // Palettes
  const grid = document.getElementById('wz-palettes');
  if (grid) {
    const list = THEME_PALETTES.slice(0, 7);
    const activeId = (THEME_PALETTES.find(isPaletteActive) || {}).id;
    const sig = list.map(p => p.id).join() + '|' + (activeId || 'custom');
    if (grid.dataset.sig !== sig) {
      grid.dataset.sig = sig;
      grid.innerHTML = list.map(p => `
        <button type="button" class="wz-pal${p.id === activeId ? ' on' : ''}" role="radio" aria-checked="${p.id === activeId}" data-id="${p.id}" title="${wzEsc(p.name)}">
          <span class="wz-pal-sw" style="--a:${p.accent};--b:${p.bg}"></span>
          <span class="wz-pal-name">${wzEsc(p.name)}</span>
        </button>`).join('') + `
        <button type="button" class="wz-pal${activeId ? '' : ' on'}" role="radio" aria-checked="${!activeId}" data-id="custom">
          <span class="wz-pal-sw custom" style="--a:${accent};--b:${bg}"></span>
          <span class="wz-pal-name">Custom</span>
        </button>`;
    } else {
      const cs = grid.querySelector('.custom');
      if (cs) { cs.style.setProperty('--a', accent); cs.style.setProperty('--b', bg); }
    }
  }

  // Chips
  const bgStyle = settings.background_style || 'Default';
  const anim = settings.background_animation_style || 'Build Plate';
  wzRenderChips('wz-bg-style', WZ_BG_STYLES, WZ_BG_STYLE_LABELS, bgStyle);
  wzRenderChips('wz-bg-anim', WZ_ANIMS, WZ_ANIM_LABELS, anim);

  // Surface toggles
  const wzTr = document.getElementById('wz-transparency');
  if (wzTr) wzTr.checked = settings.enable_transparency !== false;
  const wzTi = document.getElementById('wz-panel-tint');
  if (wzTi) wzTi.checked = settings.enable_panel_tint !== false;

  // Notifications
  const st = NOTIF_STYLES.find(s => s.name === normalizeNotifStyleName(settings.notification_style)) || NOTIF_STYLES.find(x => x.name === NOTIF_DEFAULT_STYLE);
  const nm = document.getElementById('wz-notif-name'); if (nm) nm.textContent = st.name;
  const stage = document.getElementById('wz-notif-stage');
  if (stage && stage.dataset.style !== st.name) {
    stage.dataset.style = st.name;
    stage.innerHTML = `<div class="toast toast-success ${st.cls}"><span class="toast-icon">\u2714</span><div class="toast-content"><div class="toast-title">Download complete</div><div class="toast-message">Fabric 1.21 is ready</div></div></div>`;
  }
}

function wzRenderChips(id, values, labels, current) {
  const box = document.getElementById(id);
  if (!box) return;
  const sig = current;
  if (box.dataset.sig === sig && box.childElementCount) return;
  box.dataset.sig = sig;
  box.innerHTML = values.map(v => `<button type="button" class="wz-chip${v === current ? ' on' : ''}" role="radio" aria-checked="${v === current}" data-v="${wzEsc(v)}">${wzEsc(labels[v] || v)}</button>`).join('');
}

function wzCommitTheme() {
  applyThemeFromSettings();
  saveSettingsDebounced();
}

function wzStepNotif(dir) {
  const cur = NOTIF_STYLES.findIndex(s => s.name === normalizeNotifStyleName(settings && settings.notification_style));
  const next = NOTIF_STYLES[(Math.max(cur, 0) + dir + NOTIF_STYLES.length) % NOTIF_STYLES.length];
  if (!settings) settings = {};
  settings.notification_style = next.name;
  wzSyncAppearance();
  saveSettingsDebounced();
}

// ── Account step ───────────────────────────────────────────────────
function showSetupAccountView(view) {
  const map = { choice: 'setup-account-choice', msa: 'setup-account-msa-section', offline: 'setup-account-offline-section', elyby: 'setup-account-elyby-section' };
  Object.entries(map).forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const show = k === view;
    el.classList.toggle('hidden', !show);
    if (show && wzMotionOn()) { el.classList.remove('wz-in'); void el.offsetWidth; el.classList.add('wz-in'); }
  });
}

async function updateSetupAccountExistingMsg() {
  let accounts = [];
  try { accounts = (await api.getAccounts()) || []; } catch (_) {}
  wzAccountCount = accounts.length;
  const list = document.getElementById('wz-acc-list');
  if (list) {
    list.innerHTML = accounts.map(a => {
      const kind = a.account_type === 'microsoft' ? 'Microsoft' : a.account_type === 'elyby' ? 'Ely.by' : 'Free/Offline';
      const init = wzEsc((a.username || '?').charAt(0).toUpperCase());
      return `<div class="wz-acc">
        <span class="wz-acc-av"><b>${init}</b><img alt="" onerror="this.remove()"></span>
        <span class="wz-acc-name">${wzEsc(a.username)}</span>
        <span class="wz-acc-kind">${kind}</span>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
      </div>`;
    }).join('');
    list.querySelectorAll('.wz-acc-av img').forEach((img, i) => setAccountHead(img, accounts[i]));
    list.classList.toggle('hidden', !accounts.length);
  }
  const choice = document.getElementById('setup-account-choice');
  if (choice) choice.dataset.more = accounts.length ? '1' : '';
  wzUpdateFooter();
}

function wzValidateUsername() {
  const input = document.getElementById('setup-username');
  const btn = document.getElementById('setup-btn-offline-create');
  const hint = document.getElementById('wz-user-hint');
  const av = document.getElementById('wz-user-av');
  const v = input ? input.value.trim() : '';
  const blocked = WZ_USERNAME_RE.test(v) && isUsernameInappropriate(v);
  const ok = WZ_USERNAME_RE.test(v) && !blocked;
  if (btn) btn.disabled = !ok;
  if (av) av.textContent = v ? v.charAt(0).toUpperCase() : '?';
  if (hint) {
    const bad = v && !ok;
    hint.classList.toggle('bad', !!bad);
    hint.textContent = !bad ? '3–16 characters. Letters, numbers and underscores.'
      : blocked ? "That name isn't allowed. Please pick another."
      : v.length < 3 ? 'A little longer. Names need at least 3 characters.'
      : 'Only letters, numbers and underscores are allowed.';
  }
}

// ── Footer / navigation ────────────────────────────────────────────
function wzUpdateFooter() {
  const step = currentSetupStep;
  const prev = document.getElementById('btn-setup-prev');
  const skip = document.getElementById('btn-setup-skip-step');
  const next = document.getElementById('btn-setup-next');
  const hint = document.getElementById('wz-hint');
  if (!next) return;
  prev.classList.toggle('hidden', step === 1);
  skip.classList.add('hidden');
  next.disabled = false;
  let hintText = '';
  if (step === 1) next.textContent = 'Get started';
  else if (step === 2) next.textContent = 'Continue';
  else if (step === 3) {
    next.textContent = 'Continue';
    if (!wzAccountCount) {
      next.disabled = true;
      skip.classList.remove('hidden');
      hintText = 'Add an account to continue, or skip for now.';
    }
  } else {
    next.textContent = 'Create my first instance';
    skip.textContent = 'Open launcher';
    skip.classList.remove('hidden');
  }
  if (step !== 4) skip.textContent = 'Skip for now';
  // Last step: "Open launcher" takes the primary style and the right-hand spot.
  const last = step === 4;
  skip.classList.toggle('wz-btn-primary', last);
  skip.classList.toggle('wz-btn-quiet', !last);
  skip.style.order = last ? '1' : '';
  next.classList.toggle('wz-btn-primary', !last);
  next.classList.toggle('wz-btn-quiet', last);
  if (hint) hint.textContent = hintText;
}

async function wzFillSummary() {
  const pal = THEME_PALETTES.find(isPaletteActive);
  const theme = document.getElementById('wz-sum-theme');
  if (theme) theme.innerHTML = `<span class="wz-pal-sw sm" style="--a:${currentAccentColor()};--b:${(settings && settings.bg_color) || '#0A0A0F'}"></span>${wzEsc(pal ? pal.name : 'Custom')}`;
  const acc = document.getElementById('wz-sum-acc');
  if (!acc) return;
  let accounts = [];
  try { accounts = (await api.getAccounts()) || []; } catch (_) {}
  const a = accounts.find(x => x.is_active) || accounts[0];
  acc.textContent = a ? `${a.username} · ${a.account_type === 'microsoft' ? 'Microsoft' : a.account_type === 'elyby' ? 'Ely.by' : 'Free/Offline'}` : 'None yet. Add one from the account menu.';
  acc.classList.toggle('dim', !a);
}

function showSetupStep(step, instant) {
  step = Math.min(WZ_STEPS, Math.max(1, step));
  const from = currentSetupStep;
  const sheet = document.getElementById('wz-sheet');
  const pages = [...document.querySelectorAll('.wz-page')];
  const target = document.getElementById('wz-step-' + step);
  if (!sheet || !target) return;

  if (from === 3 && step !== 3) wzElybyCancel();
  currentSetupStep = step;
  sheet.dataset.step = step;
  document.querySelectorAll('.wz-step-btn').forEach(b => {
    const n = +b.dataset.step;
    b.classList.toggle('active', n === step);
    b.classList.toggle('done', n < step);
    b.disabled = n > step;
    b.setAttribute('aria-current', n === step ? 'step' : 'false');
  });
  sheet.style.setProperty('--wz-progress', ((step - 1) / (WZ_STEPS - 1)).toString());

  if (step === 3) { updateSetupAccountExistingMsg(); }
  if (step === 4) { wzFillSummary(); }
  wzUpdateFooter();

  const animate = !instant && from !== step && wzMotionOn();
  const dir = step > from ? 'fwd' : 'back';
  const current = pages.find(p => p.classList.contains('active'));

  const reveal = () => {
    pages.forEach(p => { p.classList.remove('active', 'wz-enter-fwd', 'wz-enter-back', 'wz-leave'); });
    target.classList.add('active');
    const sc = target.querySelector('.wz-scroll'); if (sc) sc.scrollTop = 0;
    if (animate) {
      target.classList.add('wz-enter-' + dir);
      setTimeout(() => {
        target.classList.remove('wz-enter-fwd', 'wz-enter-back');
        // Removing the entry class hands elements back to their own wzFade,
        // which the browser restarts from invisible (a flash). Skip to its end.
        target.getAnimations?.({ subtree: true })
          .filter(a => a.animationName === 'wzFade')
          .forEach(a => a.finish());
      }, 900);
    }
    wzBusy = false;
  };

  if (animate && current && current !== target) {
    wzBusy = true;
    current.classList.add('wz-leave');
    setTimeout(reveal, 140);
  } else {
    reveal();
  }
}

async function handleSetupStepSubmit(step) {
  if (step === 3) {
    if (setupDeviceFlow) setupDeviceFlow.stopDevicePolling();
    wzElybyCancel();
    if (!wzAccountCount) {
      showToast('Add an account first, or skip this step', 'warning');
      return false;
    }
  }
  if (step === 2) {
    if (!settings) settings = {};
    await saveSettingsNow();
  }
  return true;
}

async function wzNext() {
  if (wzBusy) return;
  try {
    if (!(await handleSetupStepSubmit(currentSetupStep))) return;
    if (currentSetupStep < WZ_STEPS) showSetupStep(currentSetupStep + 1);
    else await finishSetupWizard({ createInstance: true });
  } catch (err) {
    console.error('Setup error:', err);
    showToast('Setup error: ' + (err.message || err), 'error');
  }
}

// ── Ely.by sign-in (browser OAuth) for the Account step ─────────────
let wzElybyTimer = null;

function wzElybyReset() {
  if (wzElybyTimer) { clearInterval(wzElybyTimer); wzElybyTimer = null; }
  document.getElementById('setup-elyby-idle')?.classList.remove('hidden');
  document.getElementById('setup-elyby-waiting')?.classList.add('hidden');
  document.getElementById('setup-elyby-error')?.classList.add('hidden');
}

async function wzElybyCancel() {
  const waiting = !document.getElementById('setup-elyby-waiting')?.classList.contains('hidden');
  wzElybyReset();
  if (waiting) { try { await api.elybyOauthCancel(); } catch (_) { /* best-effort */ } }
}

function wzElybyFail(err, fallback) {
  const el = document.getElementById('setup-elyby-error');
  if (!el) return;
  el.textContent = typeof err === 'string' && err ? err : fallback;
  el.classList.remove('hidden');
}

async function wzElybyStart() {
  const $ = id => document.getElementById(id);
  $('setup-elyby-error')?.classList.add('hidden');
  let url;
  try {
    url = await api.elybyOauthStart();
  } catch (err) {
    wzElybyFail(err, 'Could not start Ely.by sign-in.');
    return;
  }
  $('setup-elyby-idle')?.classList.add('hidden');
  $('setup-elyby-waiting')?.classList.remove('hidden');
  if (url) {
    invoke('open_url_in_browser', { url }).catch(() => {
      showToast('Could not open your browser. Use "Reopen browser tab" to try again.', 'warning');
    });
  }

  if (wzElybyTimer) clearInterval(wzElybyTimer);
  wzElybyTimer = setInterval(async () => {
    try {
      const account = await api.elybyOauthPoll();
      if (!account) return;
      clearInterval(wzElybyTimer); wzElybyTimer = null;
      wzElybyReset();
      await refreshAccountUI();
      showToast(`Signed in as ${account.username || 'Ely.by account'}`, 'success');
      showSetupAccountView('choice');
      await updateSetupAccountExistingMsg();
    } catch (err) {
      clearInterval(wzElybyTimer); wzElybyTimer = null;
      $('setup-elyby-waiting')?.classList.add('hidden');
      $('setup-elyby-idle')?.classList.remove('hidden');
      wzElybyFail(err, 'Ely.by sign-in failed.');
    }
  }, 2000);
}

function initSetupWizard() {
  const $ = id => document.getElementById(id);

  setupDeviceFlow = createDeviceSignInFlow({
    methodChoiceEl: $('setup-msa-method-choice'),
    devicePanelEl: $('setup-msa-device-panel'),
    deviceCodeEl: $('setup-msa-device-code'),
    deviceStatusEl: $('setup-msa-device-status'),
    onSuccess: async (account) => {
      await refreshAccountUI();
      showToast(`Signed in as ${account.username || 'Microsoft account'}`, 'success');
      showSetupAccountView('choice');
      await updateSetupAccountExistingMsg();
    },
  });

  // Dim the code until Microsoft hands one back.
  const codeEl = $('setup-msa-device-code');
  if (codeEl) {
    const mark = () => codeEl.classList.toggle('ready', !codeEl.textContent.includes('—'));
    new MutationObserver(mark).observe(codeEl, { childList: true, characterData: true, subtree: true });
    mark();
  }

  $('setup-btn-choice-msa')?.addEventListener('click', () => showSetupAccountView('msa'));
  $('setup-btn-choice-offline')?.addEventListener('click', () => {
    showSetupAccountView('offline');
    wzValidateUsername();
    setTimeout(() => $('setup-username')?.focus(), 60);
  });
  document.querySelectorAll('.setup-btn-back-to-choices').forEach(b => b.addEventListener('click', () => {
    setupDeviceFlow.cancel();
    showSetupAccountView('choice');
  }));
  $('setup-btn-msa-device-login')?.addEventListener('click', () => setupDeviceFlow.start());
  $('setup-btn-msa-device-open')?.addEventListener('click', () => setupDeviceFlow.openVerificationLink());
  $('setup-btn-msa-device-cancel')?.addEventListener('click', () => { setupDeviceFlow.cancel(); showSetupAccountView('choice'); });

  // Ely.by lives behind the Offline page, same as in the account manager.
  $('setup-btn-choice-elyby')?.addEventListener('click', () => {
    wzElybyReset();
    showSetupAccountView('elyby');
  });
  $('setup-btn-elyby-back')?.addEventListener('click', async () => {
    await wzElybyCancel();
    showSetupAccountView('offline');
    wzValidateUsername();
  });
  $('setup-btn-elyby-login')?.addEventListener('click', wzElybyStart);
  $('setup-btn-elyby-cancel')?.addEventListener('click', wzElybyCancel);
  $('setup-btn-elyby-again')?.addEventListener('click', async () => {
    await wzElybyCancel();
    wzElybyStart();
  });

  const userInput = $('setup-username');
  async function createOffline() {
    const name = userInput ? userInput.value.trim() : '';
    if (!WZ_USERNAME_RE.test(name) || isUsernameInappropriate(name)) return;
    const btn = $('setup-btn-offline-create');
    if (btn) btn.disabled = true;
    try {
      await api.addOfflineAccount(name);
      userInput.value = '';
      await refreshAccountUI();
      showSetupAccountView('choice');
      await updateSetupAccountExistingMsg();
    } catch (err) {
      showToast('Failed to create account: ' + err, 'error');
      wzValidateUsername();
    }
  }
  $('setup-btn-offline-create')?.addEventListener('click', createOffline);
  userInput?.addEventListener('input', wzValidateUsername);
  userInput?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); createOffline(); } });

  // Navigation
  $('btn-setup-prev')?.addEventListener('click', () => { if (!wzBusy && currentSetupStep > 1) showSetupStep(currentSetupStep - 1); });
  $('btn-setup-next')?.addEventListener('click', wzNext);
  $('btn-setup-skip-step')?.addEventListener('click', async () => {
    if (wzBusy) return;
    try {
      if (currentSetupStep < WZ_STEPS) showSetupStep(currentSetupStep + 1);
      else await finishSetupWizard({ createInstance: false });
    } catch (err) { showToast('Setup error: ' + (err.message || err), 'error'); }
  });
  $('btn-setup-skip-all')?.addEventListener('click', async () => {
    try { await finishSetupWizard({ createInstance: false }); }
    catch (err) { showToast('Setup error: ' + (err.message || err), 'error'); }
  });
  document.querySelectorAll('.wz-step-btn').forEach(b => b.addEventListener('click', () => {
    const n = +b.dataset.step;
    if (!wzBusy && n < currentSetupStep) showSetupStep(n);
  }));

  // Enter advances unless the user is typing / pressing something else.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !$('tab-setup')?.classList.contains('active')) return;
    if (e.target.closest('input, textarea, select, button, [role="radio"]')) return;
    if (document.querySelector('.modal-overlay:not(.hidden), .overlay:not(.hidden)')) return;
    const next = $('btn-setup-next');
    if (currentSetupStep === WZ_STEPS) { e.preventDefault(); $('btn-setup-skip-step')?.click(); }
    else if (next && !next.disabled) { e.preventDefault(); wzNext(); }
  });

  // Appearance controls
  $('wz-palettes')?.addEventListener('click', e => {
    const btn = e.target.closest('.wz-pal'); if (!btn) return;
    if (btn.dataset.id === 'custom') { $('setup-btn-accent-picker')?.click(); return; }
    const pal = THEME_PALETTES.find(p => p.id === btn.dataset.id);
    if (pal) applyThemePalette(pal, true);
  });
  $('wz-bg-style')?.addEventListener('click', e => {
    const c = e.target.closest('.wz-chip'); if (!c) return;
    settings.background_style = c.dataset.v; wzCommitTheme();
  });
  $('wz-bg-anim')?.addEventListener('click', e => {
    const c = e.target.closest('.wz-chip'); if (!c) return;
    settings.background_animation_style = c.dataset.v; wzCommitTheme();
  });
  $('wz-transparency')?.addEventListener('change', e => {
    settings.enable_transparency = e.target.checked;
    const m = $('setting-transparency'); if (m) m.checked = e.target.checked;
    wzCommitTheme();
  });
  $('wz-panel-tint')?.addEventListener('change', e => {
    settings.enable_panel_tint = e.target.checked;
    const m = $('setting-panel-tint'); if (m) m.checked = e.target.checked;
    wzCommitTheme();
  });
  $('wz-notif-prev')?.addEventListener('click', () => wzStepNotif(-1));
  $('wz-notif-next')?.addEventListener('click', () => wzStepNotif(1));
  $('setup-btn-browse-palettes')?.addEventListener('click', () => openThemePalettesModal());

  const pick = (title, type, get, live, commit) => () => openCustomColorPicker({
    title, type, initialColor: get(),
    onLiveChange: hex => { live(hex); applyThemeFromSettings(); },
    onApply: hex => { live(hex); applyThemeFromSettings(); saveSettingsDebounced(); },
  });
  $('setup-btn-accent-picker')?.addEventListener('click', pick('Accent Color', 'accent', currentAccentColor, applyAccentColorLive));
  $('setup-btn-bg-color-picker')?.addEventListener('click', pick('Background Base Color', 'bg', () => (settings && settings.bg_color) || '#0A0A0F', applyBgColorLive));

  const hexBind = (id, apply) => {
    const el = $(id); if (!el) return;
    const h = () => {
      let v = el.value.trim(); if (!v.startsWith('#')) v = '#' + v;
      if (/^#[0-9a-f]{6}$/i.test(v)) { apply(v); applyThemeFromSettings(); saveSettingsDebounced(); }
    };
    el.addEventListener('input', h);
    el.addEventListener('blur', () => { el.value = (id.includes('accent') ? currentAccentColor() : (settings.bg_color || '#0A0A0F')).toUpperCase(); });
  };
  hexBind('setup-accent-hex-input', applyAccentColorLive);
  hexBind('setup-bg-hex-input', applyBgColorLive);
  $('setup-btn-reset-accent')?.addEventListener('click', () => { applyAccentColorLive(ACCENT_DEFAULT); applyThemeFromSettings(); saveSettingsDebounced(); });
  $('setup-btn-reset-bg-color')?.addEventListener('click', () => { applyBgColorLive('#0A0A0F'); applyThemeFromSettings(); saveSettingsDebounced(); });

  api.getSystemInfo().then(info => {
    const v = $('wz-version'); if (v && info.launcher_version) v.textContent = 'Zero Launcher ' + info.launcher_version;
    const s = $('wz-sysline'); if (s) s.textContent = [info.os_name, info.arch].filter(Boolean).join(' · ');
  }).catch(() => {});
}

async function openSetupWizard(force = false) {
  const isFinished = settings && (settings.Finished_setup === true || settings.setup_finished === true || settings.finished_setup_upper === true);
  if (!force && isFinished) return;

  closeSettingsModal();
  const tabBar = document.getElementById('tab-bar');
  if (tabBar) tabBar.classList.add('hidden');

  document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.pill-tab').forEach(b => b.classList.remove('active'));
  const page = document.getElementById('tab-setup');
  if (page) page.classList.add('active');

  currentSetupStep = 0;
  showSetupStep(1, true);
  const sheet = document.getElementById('wz-sheet');
  if (sheet && wzMotionOn()) { sheet.classList.remove('wz-open'); void sheet.offsetWidth; sheet.classList.add('wz-open'); }

  wzSyncAppearance();
  showSetupAccountView('choice');
  await updateSetupAccountExistingMsg();
}

async function finishSetupWizard(opts = {}) {
  if (setupDeviceFlow) setupDeviceFlow.cancel();
  wzElybyCancel();
  try {
    if (!settings) settings = {};
    settings.Finished_setup = true;
    settings.setup_finished = true;
    await api.updateSettings(settings);
  } catch (e) {
    console.error('Failed to save setup completion state:', e);
    showToast('Warning: Failed to save setup status: ' + e, 'warning');
  }

  const tabBar = document.getElementById('tab-bar');
  if (tabBar) tabBar.classList.remove('hidden');

  document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.pill-tab').forEach(b => b.classList.remove('active'));
  document.querySelector('.pill-tab[data-tab="instances"]')?.classList.add('active');
  document.getElementById('tab-instances')?.classList.add('active');

  playUiReveal();
  if (opts.createInstance) setTimeout(() => document.getElementById('btn-new-instance')?.click(), 380);
  else showToast('Setup complete. Welcome to Zero Launcher.', 'success');
}

function initCustomTitlebar() {
  const minBtn = document.getElementById('titlebar-minimize');
  const maxBtn = document.getElementById('titlebar-maximize');
  const closeBtn = document.getElementById('titlebar-close');
  const titlebar = document.getElementById('custom-titlebar');
  const dragArea = titlebar?.querySelector('.titlebar-drag-area');

  const doMinimize = async () => {
    try { await invoke('window_minimize'); } catch (_) {
      try { await window.__TAURI__?.window?.getCurrentWindow?.()?.minimize(); } catch (_) {}
    }
  };

  // Guard against double-toggles (double-click on the titlebar fires both
  // Tauri's own drag-region handler and our dblclick handler, which used to
  // maximize and instantly restore the window → flicker / vanishing window).
  let toggleMaxBusy = false;
  const doToggleMaximize = async () => {
    if (toggleMaxBusy) return;
    toggleMaxBusy = true;
    try { await invoke('window_toggle_maximize'); } catch (_) {
      try { await window.__TAURI__?.window?.getCurrentWindow?.()?.toggleMaximize(); } catch (_) {}
    }
    setTimeout(() => { toggleMaxBusy = false; }, 400);
  };

  // Debounced: when the UI is lagging, impatient clicks used to queue up
  // several close requests (5 in one second in a real crash log).
  let closeBusy = false;
  const doClose = async () => {
    if (closeBusy) return;
    closeBusy = true;
    setTimeout(() => { closeBusy = false; }, 1500);
    try { await invoke('window_close'); } catch (_) {
      try { await window.__TAURI__?.window?.getCurrentWindow?.()?.close(); } catch (_) {}
    }
  };

  if (minBtn) minBtn.addEventListener('click', doMinimize);
  if (maxBtn) maxBtn.addEventListener('click', doToggleMaximize);
  if (closeBtn) closeBtn.addEventListener('click', doClose);

  let resizeRaf = null;
  const updateMaximizeState = () => {
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(async () => {
      try {
        const isMax = await invoke('window_is_maximized');
        document.documentElement.classList.toggle('is-maximized', !!isMax);
      } catch (_) {
        try {
          const win = window.__TAURI__?.window?.getCurrentWindow?.();
          const isMax = await win?.isMaximized?.();
          document.documentElement.classList.toggle('is-maximized', !!isMax);
        } catch (_) {}
      }
    });
  };
  window.addEventListener('resize', updateMaximizeState, { passive: true });
  setTimeout(updateMaximizeState, 50);

  // Window dragging.
  //  • Windows / macOS: Tauri's built-in `data-tauri-drag-region` handling is
  //    reliable and also handles double-click-to-maximize natively. Adding our
  //    own startDragging()/dblclick handlers on top of it made BOTH fire,
  //    which broke dragging on Windows and toggled maximize twice.
  //  • Linux (WebKitGTK): the attribute can be flaky, so we drive
  //    startDragging() ourselves and strip the attribute from those elements
  //    so the two never run together.
  const isLinuxWebview = /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
  if (isLinuxWebview) {
    const manualDragTargets = [titlebar, dragArea, document.querySelector('.sl-drag')].filter(Boolean);
    manualDragTargets.forEach(el => {
      el.removeAttribute('data-tauri-drag-region');
      el.querySelectorAll('[data-tauri-drag-region]').forEach(c => c.removeAttribute('data-tauri-drag-region'));
    });

    const startNativeDrag = (e) => {
      if (e.button !== 0) return; // only left button drags
      if (e.target.closest('.titlebar-controls')) return;
      if (e.detail > 1) return;   // second click of a double-click: let dblclick handle it
      e.preventDefault();
      try {
        const win = window.__TAURI__?.window?.getCurrentWindow?.();
        if (win?.startDragging) win.startDragging();
      } catch (_) {}
    };
    manualDragTargets.forEach(el => el.addEventListener('mousedown', startNativeDrag));

    // Double click drag area to toggle maximize
    if (dragArea) {
      dragArea.addEventListener('dblclick', (e) => {
        if (e.target.closest('.titlebar-controls')) return;
        doToggleMaximize();
      });
    }
  }

  // Native window edge / corner resize dragging (WebKitGTK frameless)
  document.querySelectorAll('.window-resize-handle').forEach(handle => {
    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const dir = handle.dataset.direction;
      if (!dir) return;
      try {
        const win = window.__TAURI__?.window?.getCurrentWindow?.();
        if (win?.startResizeDragging) {
          win.startResizeDragging(dir);
        }
      } catch (_) {}
    });
  });

  // Right-click on titlebar triggers custom rich window & launcher actions menu
  if (titlebar) {
    titlebar.addEventListener('contextmenu', async (e) => {
      if (e.target.closest('.titlebar-controls')) return;
      e.preventDefault();
      e.stopPropagation();

      let isMax = false;
      try {
        isMax = await invoke('window_is_maximized');
      } catch (_) {}

      const items = [
        // ── Window Management ──
        {
          label: isMax ? 'Restore' : 'Maximize',
          onClick: () => doToggleMaximize(),
          isPrimary: true
        },
        {
          label: 'Minimize',
          onClick: () => doMinimize()
        },
        {
          label: 'Always on Top',
          onClick: async () => {
            try {
              const onTop = await invoke('window_toggle_always_on_top');
              showToast(onTop ? 'Window pinned Always on Top' : 'Window unpinned', 'info');
            } catch (_) {}
          }
        },
        {
          label: 'Toggle Fullscreen',
          onClick: async () => {
            try { await invoke('window_toggle_fullscreen'); } catch (_) {}
          }
        },
        {
          label: 'Center Window',
          onClick: async () => {
            try { await invoke('window_center'); } catch (_) {}
          }
        },
        { type: 'divider' },

        // ── Quick Navigation ──
        {
          label: 'Instances',
          onClick: () => {
            const tab = document.querySelector('.pill-tab[data-tab="instances"]');
            if (tab) tab.click();
          }
        },
        {
          label: 'Mods',
          onClick: () => {
            const tab = document.querySelector('.pill-tab[data-tab="mods"]');
            if (tab) tab.click();
          }
        },
        {
          label: 'Discover',
          onClick: () => {
            const tab = document.querySelector('.pill-tab[data-tab="discover"]');
            if (tab) tab.click();
          }
        },
        {
          label: 'Settings',
          onClick: () => {
            const btn = document.getElementById('btn-open-settings-modal');
            if (btn) btn.click();
          }
        },
        {
          label: 'Java Manager',
          onClick: () => {
            const btn = document.getElementById('btn-open-settings-modal');
            if (btn) btn.click();
            setTimeout(() => {
              const javaTab = document.querySelector('.settings-tab-btn[data-panel="java-manager"]');
              if (javaTab) javaTab.click();
            }, 100);
          }
        },
        { type: 'divider' },

        // ── Utilities & Dev ──
        {
          label: 'Open Data Folder',
          onClick: () => {
            if (api.openLauncherFolder) api.openLauncherFolder().catch(() => {});
          }
        },
        {
          label: 'Reload Launcher',
          onClick: () => reloadLauncher()
        },
        {
          label: 'Inspect (DevTools)',
          onClick: () => {
            if (api.openDevtools) api.openDevtools().catch(() => {});
          }
        },
        { type: 'divider' },

        // ── Close ──
        {
          label: 'Close',
          onClick: () => doClose(),
          isDanger: true
        }
      ];

      showCustomMenu(e.clientX, e.clientY, items);
    });
  }
}

// ══════════════════════════════════════════════════════════════════
// BOOT & STARTUP LOADING SCREEN (Lightweight for WebKitGTK)
// ══════════════════════════════════════════════════════════════════

let splashSkipRequested = false;

let splashTarget = 0;
let splashCurrent = 0;
let splashRaf = 0;
let splashLastT = 0;

// Glides the bar toward the latest reported progress every frame, so it moves
// continuously even when updates arrive in big jumps.
function splashTick(t) {
  const arc = document.getElementById('splash-ring-arc');
  if (!arc) { splashRaf = 0; return; }
  const dt = splashLastT ? Math.min(64, t - splashLastT) : 16;
  splashLastT = t;
  const k = 1 - Math.exp(-dt / 260); // ~260ms time constant, frame-rate independent
  splashCurrent += (splashTarget - splashCurrent) * k;
  if (Math.abs(splashTarget - splashCurrent) < 0.05) splashCurrent = splashTarget;
  arc.style.transform = 'scaleX(' + (splashCurrent / 100) + ')';
  const pct = document.getElementById('splash-percent');
  if (pct) pct.textContent = Math.round(splashCurrent) + '%';
  if (splashCurrent !== splashTarget) {
    splashRaf = requestAnimationFrame(splashTick);
  } else {
    splashRaf = 0;
    splashLastT = 0;
  }
}

function setStartupSplashProgress(percent, message) {
  if (splashSkipRequested) return;
  const text = document.getElementById('splash-status-text');
  if (settings) {
    const accent = currentAccentColor();
    // Keeps the per-animation splash (and its cache for the next launch) in
    // sync with the real settings: accent + background animation type.
    if (window.__zlSplashLook) window.__zlSplashLook(settings.background_animation_style || 'Build Plate', accent, settings.background_style || 'Default');
    else {
      document.getElementById('startup-splash-screen')?.style.setProperty('--sl-accent', accent);
      try { localStorage.setItem('zl-accent', accent); } catch (_) {}
    }
  }
  splashTarget = Math.min(100, Math.max(splashTarget, percent)); // never moves backwards
  if (!splashRaf) splashRaf = requestAnimationFrame(splashTick);
  if (text && message) text.textContent = message;
}

// Plays the one-shot "panels slide in" animation (see body.zl-reveal in main.css).
function playUiReveal() {
  try {
    if (document.documentElement.classList.contains('no-ui-animations')) return;
    const b = document.body;
    b.classList.remove('zl-reveal');
    void b.offsetWidth; // restart the animation if it's triggered twice
    b.classList.add('zl-reveal');
    clearTimeout(playUiReveal._t);
    playUiReveal._t = setTimeout(() => b.classList.remove('zl-reveal'), 1300);
  } catch (_) { /* cosmetic only */ }
}

// ── Startup tab pre-warm ──────────────────────────────────────────
// Switching to Manage / Discover / Presets for the first time used to cause a
// lag spike (first data render + first layout/paint of a big page). While the
// splash is still covering the UI we visit each page once, wait for it to
// render + paint, then land back on Instances. Pages are toggled directly (not
// via the tab buttons) so there's no click sound, no Discord presence update,
// no memory trim and no tab-indicator movement.
const TAB_PREWARM_ORDER = ['mods', 'discover', 'presets', 'instances'];
const TAB_PREWARM_DATA_MS = 600;      // cap for all the data, loaded in parallel
let tabPrewarmRestore = null;         // set while a pre-warm is running
let creatorPrewarmActive = false;     // true while the New Instance menu is being warmed

function prewarmWaitFrames(maxMs = 150) {
  // Two rAFs = layout + paint committed. The timeout keeps this from hanging
  // when the window is hidden (e.g. started minimised to tray) and rAF is paused.
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, maxMs);
  });
}

function prewarmWithTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(resolve => setTimeout(resolve, ms)),
  ]);
}

// Opens and closes the New Instance menu once behind the splash so its first
// real open doesn't pay for layout, image decode and GPU layer creation.
async function prewarmCreator() {
  if (!creatorApi || !creatorApi.openCreatorSection || splashSkipRequested) return;
  creatorPrewarmActive = true;
  try {
    creatorApi.openCreatorSection();
    await prewarmWaitFrames(200);   // first paint
    if (splashSkipRequested) return;
    creatorApi.forceCloseCreatorSection(); // hidden by the splash, no exit animation needed
  } catch (e) {
    console.warn('[prewarm] new instance menu pre-warm failed (non-fatal):', e);
  } finally {
    creatorPrewarmActive = false;
  }
}

async function prewarmTabs(fastMode = false) {
  const pages = Array.from(document.querySelectorAll('.tab-page'));
  const home = document.getElementById('tab-instances');
  // Only run from the normal Instances landing (not during the setup wizard).
  if (!home || !home.classList.contains('active')) return;

  const animClasses = ['tab-leave-l', 'tab-leave-r', 'tab-enter-l', 'tab-enter-r'];
  const showPage = (tab) => {
    pages.forEach(p => {
      p.classList.remove(...animClasses);
      p.classList.toggle('active', p.id === 'tab-' + tab);
    });
  };
  const setPreview = (running) => {
    if (!skinMiniPreviewInstance) return;
    skinMiniPreviewInstance.renderPaused = !running;
    if (running) {
      try { resizeSkinMiniPreview(); updateSkinMiniPreview(); } catch (_) {}
    }
  };

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    const room = document.getElementById('dressing-room-overlay');
    if (room) { room.classList.remove('dr-open'); room.classList.add('hidden'); }
    showPage('instances');
    setPreview(true);
    try { CustomScrollbars.updateAll && CustomScrollbars.updateAll(); } catch (_) {}
  };
  tabPrewarmRestore = restore;

  try {
    showPage('mods');
    setPreview(false);
    if (typeof window.updateContentTypeAvailability === 'function') window.updateContentTypeAvailability();

    const mods = async () => {
      await loadModInstances();
      if (['mod', 'resourcepack', 'shaderpack', 'screenshot', 'world'].includes(activeContentType)) {
        await loadMods({ auto: false });
      } else {
        setContentType(activeContentType);
      }
    };
    // All at once, so the wait is the slowest job instead of the sum of them.
    const jobs = [
      mods(),
      initDiscoverTabIfNeeded(),
      initPresetsTabIfNeeded(),
      populateDressingRoomSkins(),
      populateDressingRoomCapes(),
    ].map((job) => Promise.resolve(job).catch(() => {}));
    await prewarmWithTimeout(Promise.all(jobs), fastMode ? 250 : TAB_PREWARM_DATA_MS);
    try { hideModsTabLoading(); } catch (_) {}

    // Then paint each page once.
    for (const tab of TAB_PREWARM_ORDER) {
      if (splashSkipRequested || tab === 'instances') break;
      showPage(tab);
      if (tab === 'mods') window.refreshContentTypeIndicator?.(true);
      if (tab === 'discover') window.refreshDiscoverIndicators?.();
      refreshCardCullingIn(document.getElementById('tab-' + tab));
      if (!fastMode) await prewarmWaitFrames();
    }

    // And the Dressing Room, behind the splash.
    const room = document.getElementById('dressing-room-overlay');
    if (room && !fastMode && !splashSkipRequested) {
      room.classList.remove('hidden');
      room.classList.add('dr-open');
      await prewarmWaitFrames();
    }

    // Land on Instances first, then warm the New Instance menu on top of it.
    restore();
    if (!fastMode) await prewarmCreator();
  } catch (e) {
    console.warn('[prewarm] tab pre-warm failed (non-fatal):', e);
  } finally {
    restore();
    tabPrewarmRestore = null;
  }
  // Let the Instances page paint once more before the splash fades.
  await prewarmWaitFrames();
}

function hideStartupSplashScreen(immediate = false) {
  const splash = document.getElementById('startup-splash-screen');
  if (!splash) return;
  if (immediate) {
    playUiReveal();
    splash.classList.add('splash-hidden');
    setTimeout(() => {
      try { splash.remove(); } catch (_) { splash.style.display = 'none'; }
    }, 200);
    return;
  }
  setStartupSplashProgress(100, 'Welcome to Zero Launcher');
  setTimeout(() => {
    splash.classList.add('splash-hidden');
    playUiReveal();
    setTimeout(() => {
      try { splash.remove(); } catch (_) { splash.style.display = 'none'; }
    }, 250);
  }, 450);
}

document.addEventListener('DOMContentLoaded', async () => {
  // If launched via shortcut, keep main window hidden in system tray immediately
  const startupCliArgsPromise = api.getCliLaunchArgs().catch(() => null);
  startupCliArgsPromise.then(args => {
    if (args) {
      console.log('[CLI Launch] Startup args received:', JSON.stringify(args));
      // Missing instance → leave the window visible so the prompt can show;
      // handleCliLaunch hides the window itself once the instance is confirmed.
      handleCliLaunch(args).catch(e => console.error('[CLI Launch] handleCliLaunch crashed:', e));
    }
  });

  // Launcher version in the splash corner (filled in once the backend answers).
  api.getSystemInfo().then((info) => {
    const v = document.getElementById('splash-version');
    if (v && info && info.launcher_version) {
      v.textContent = 'v' + info.launcher_version;
      v.classList.add('on');
    }
  }).catch(() => {});

  const skipBtn = document.getElementById('splash-skip-btn');
  if (skipBtn) {
    skipBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      splashSkipRequested = true;
      if (tabPrewarmRestore) tabPrewarmRestore(); // never reveal a half-warmed tab
      if (creatorPrewarmActive && creatorApi && creatorApi.forceCloseCreatorSection) {
        creatorApi.forceCloseCreatorSection(); // don't leave the menu open under the splash
      }
      hideStartupSplashScreen(true);
    });
  }

  // On WebKitGTK, use the minimum viable frame-boundary delay for
  // synchronous-only phases (just enough to commit the DOM batch and
  // repaint the splash progress arc before the next batch starts).
  // Phases that contain real async work (getSettings, refreshAccountUI,
  // refreshInstances) already yield naturally and need no extra padding.
  const PHASE_DELAY = IS_WEBKIT_GTK ? 0 : 30;

  const delay = (ms) => {
    if (splashSkipRequested) return Promise.resolve();
    return new Promise(res => setTimeout(res, ms));
  };

  // Phase 1: Core Subsystems & Window Chrome
  setStartupSplashProgress(12, 'Initializing window & core subsystems…');
  initCustomTitlebar();
  initClickSoundListener();
  initTabs();
  initAccountDropdown();
  initDownloadWidget();
  initHiddenWindowsWidget();
  initInstanceActions();
  initRunningInstancesWidget();
  initCustomContextMenu();
  await delay(PHASE_DELAY);

  // Phase 2: Configuration & Settings
  setStartupSplashProgress(28, 'Loading settings & system preferences…');
  const loadedSettings = await api.getSettings().catch(e => {
    console.error('Settings load failed', e);
    return { game_directory: '' };
  });
  settings = loadedSettings || { game_directory: '' };
  initSettings();
  initWindowBehaviorSettings();
  await delay(PHASE_DELAY);

  // Phase 3: Player Profiles & Accounts
  setStartupSplashProgress(45, 'Connecting accounts & user profiles…');
  await refreshAccountUI().catch(e => console.error('Accounts load failed', e));
  initSkinViewerUI();
  initDressingRoomUI();
  initDiscoverProjectModal();
  await delay(PHASE_DELAY);

  // Phase 4: Minecraft Instances & Scanning
  setStartupSplashProgress(62, 'Scanning Minecraft versions & instances…');
  await refreshInstances().catch(e => console.error('Instances load failed', e));
  await delay(PHASE_DELAY);

  // Phase 5: Starfield Engine & Instance Rendering
  setStartupSplashProgress(76, 'Starting background animation…');
  BG.init();
  CustomScrollbars.init();
  populateSettingsUI();
  BG.applyBackgroundImage();
  renderInstanceList();
  {
    const fallbackId = pickFallbackInstance();
    if (fallbackId) selectInstance(fallbackId);
  }
  await delay(PHASE_DELAY);

  // Phase 6: 3D Standee & Diagnostic Windows
  setStartupSplashProgress(88, 'Pre-warming 3D player standee & shaders…');
  await initSkinMiniPreview().catch(() => {});
  initCrashTroubleshootWindow();
  initJvmArgsWindow();
  initInstanceTroubleshootWindow();
  initCrashDialog();
  initLaunchVerifyStatus();
  await delay(PHASE_DELAY);

  // Phase 7: Mod Manager, Discover & Presets
  setStartupSplashProgress(96, 'Preparing mod catalog & discover cache…');
  initMods();
  initModpackImportOverlay();
  initDiscoverModpackDirOverlay();
  initDiscover();
  initApplyPresetOverlayEvents();
  initExportModsOverlayEvents();
  initImportModsOverlayEvents();
  initAutoUpdate();
  initNativeDragOut();
  initUpdateChecker();
  initUpdateConsentPrompt();

  // Setup wizard check
  const isFinished = settings && (settings.Finished_setup === true || settings.setup_finished === true || settings.finished_setup_upper === true);
  if (!isFinished) {
    initSetupWizard();
    openSetupWizard(false);
  } else {
    initSetupWizard();
  }
  await delay(PHASE_DELAY);

  // Phase 7.5: Pre-warm Manage / Discover / Presets behind the splash so the
  // first real tab switch is smooth, then return to Instances.
  if (isFinished && !splashSkipRequested) {
    setStartupSplashProgress(98, 'Warming up tabs…');
    await prewarmTabs(!!window.__REOPENED_FROM_TRAY);
  }

  // Phase 8: Finalized — one short breath so the 100% arc renders
  // before the splash fades, then dismiss immediately.
  setStartupSplashProgress(100, 'Welcome to Zero Launcher');
  await delay(window.__REOPENED_FROM_TRAY ? 30 : (IS_WEBKIT_GTK ? 80 : 150));
  hideStartupSplashScreen();

  initChangelogsModal();

  // Background update checks after splash is dismissed
  checkSelectedInstanceForUpdates().catch(e => console.error('Startup update check failed', e));

  // Pre-warm lazy tabs in the background so the first-ever switch to
  // Discover or Presets doesn't cause a visible lag spike.  We stagger them
  // with small timeouts so neither one blocks the main thread right as the
  // splash finishes fading out.
  setTimeout(() => {
    try { initDiscoverTabIfNeeded(); } catch (_) {}
  }, 300);
  setTimeout(() => {
    try { initPresetsTabIfNeeded(); } catch (_) {}
  }, 600);

  // Single-instance CLI launch event listener
  if (typeof listen === 'function') {
    listen('cli-launch-instance', (evt) => {
      if (evt && evt.payload) handleCliLaunch(evt.payload);
    });
  }
});

function initUpdateConsentPrompt() {
  if (!settings) return;
  if (settings.auto_check_launcher_updates === true) return;
  if (settings.update_prompt_dont_ask_again === true) return;
  // Don't stack this on top of the first-run Setup Wizard — it's jarring
  // to have an update-consent popup appear over onboarding. It'll show on
  // the next normal launch once setup is finished instead.
  const isSetupFinished = settings.Finished_setup === true || settings.setup_finished === true || settings.finished_setup_upper === true;
  if (!isSetupFinished) return;

  const overlay = document.getElementById('update-consent-overlay');
  if (!overlay) return;

  const denyBtn = document.getElementById('btn-update-consent-deny');
  const allowBtn = document.getElementById('btn-update-consent-allow');

  const respond = async (allow) => {
    settings.auto_check_launcher_updates = allow;
    settings.update_prompt_dont_ask_again = true;
    const elToggle = document.getElementById('setting-auto-check-launcher-updates');
    if (elToggle) elToggle.checked = allow;
    overlay.classList.add('hidden');
    try {
      await api.updateSettings(settings);
    } catch (e) {
      console.error('Failed to save update preference', e);
    }
    if (allow) {
      // They just opted in — go ahead and run the check now instead of
      // waiting for the next launch.
      api.checkForUpdate().then((update) => {
        if (update && typeof window.__ZL_autoUpdate === 'function') {
          window.__ZL_autoUpdate(update);
        }
      }).catch(() => {});
    }
  };

  denyBtn.addEventListener('click', () => respond(false));
  allowBtn.addEventListener('click', () => respond(true));

  overlay.classList.remove('hidden');
}

// ═══════════════════════════════════════════════════════════════════════
// AUTO-UPDATE
//
// ═══════════════════════════════════════════════════════════════════════

const UPDATE_IDLE_MS = 60000;

function initChangelogsModal() {
  const openBtn = document.getElementById('btn-open-changelogs');
  const overlay = document.getElementById('changelogs-overlay');
  const closeBtn = document.getElementById('btn-close-changelogs-overlay');
  const bodyEl = document.getElementById('changelogs-modal-body');
  const subtitleEl = document.getElementById('changelogs-modal-subtitle');
  if (!openBtn || !overlay || !bodyEl) return;

  let cachedData = null;
  let loading = false;

  const renderState = (message, withRetry = false) => {
    bodyEl.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'changelogs-state';
    const text = document.createElement('span');
    text.textContent = message;
    wrap.appendChild(text);
    if (withRetry) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn-ghost btn-small';
      retryBtn.textContent = 'Retry';
      retryBtn.addEventListener('click', () => loadChangelogs(true));
      wrap.appendChild(retryBtn);
    }
    bodyEl.appendChild(wrap);
  };

  const renderChangelogs = (data) => {
    const current = (data && data.current_version) || '';
    const latest = (data && data.latest_version) || '';
    const entries = Array.isArray(data && data.entries) ? data.entries : [];

    if (subtitleEl) {
      subtitleEl.textContent = current
        ? `Running v${current} — ${entries.length} release${entries.length === 1 ? '' : 's'} with changelogs`
        : 'All Zero Launcher releases & changelogs';
    }

    if (!entries.length) {
      renderState('No changelogs found in the manifest.');
      return;
    }

    bodyEl.innerHTML = '';
    entries.forEach((entry) => {
      const isCurrent = current && entry.version === current;
      const isLatest = latest && entry.version === latest;

      const card = document.createElement('div');
      card.className = 'changelog-version-card' + (isCurrent ? ' is-current' : '');

      const head = document.createElement('div');
      head.className = 'changelog-version-head';

      const verTag = document.createElement('span');
      verTag.className = 'changelog-version-tag';
      verTag.textContent = `v${entry.version}`;
      head.appendChild(verTag);

      if (isLatest) {
        const badge = document.createElement('span');
        badge.className = 'changelog-badge changelog-badge-latest';
        badge.textContent = 'Latest';
        head.appendChild(badge);
      }
      if (isCurrent) {
        const badge = document.createElement('span');
        badge.className = 'changelog-badge changelog-badge-current';
        badge.textContent = 'Current';
        head.appendChild(badge);
      }

      card.appendChild(head);

      const list = document.createElement('ul');
      list.className = 'changelog-notes-list';
      (entry.notes || []).forEach((note) => {
        const li = document.createElement('li');
        li.textContent = note;
        list.appendChild(li);
      });
      card.appendChild(list);

      bodyEl.appendChild(card);
    });
  };

  const loadChangelogs = async (force = false) => {
    if (cachedData && !force) {
      renderChangelogs(cachedData);
      return;
    }
    if (loading) return;
    loading = true;
    renderState('Loading changelogs…');
    try {
      const data = await api.getAllChangelogs();
      cachedData = data;
      renderChangelogs(data);
    } catch (e) {
      console.error('Failed to fetch changelogs:', e);
      renderState(`Failed to load changelogs: ${e}`, true);
    } finally {
      loading = false;
    }
  };

  let closeTimer = null;

  const openModal = () => {
    clearTimeout(closeTimer);
    overlay.classList.remove('closing', 'hidden');
    loadChangelogs(false);
  };

  const closeModal = () => {
    if (overlay.classList.contains('hidden') || overlay.classList.contains('closing')) return;
    overlay.classList.add('closing');
    closeTimer = setTimeout(() => {
      overlay.classList.add('hidden');
      overlay.classList.remove('closing');
    }, 210);
  };

  openBtn.addEventListener('click', openModal);
  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) {
      closeModal();
    }
  });

  // If an update was installed before rebooting, open the changelogs window
  // automatically once the launcher boots into the new version.
  (async () => {
    try {
      const updatedFrom = localStorage.getItem('zl_updated_from_version');
      if (!updatedFrom) return;
      const currentVer = await api.getLauncherVersion();
      if (currentVer && updatedFrom !== currentVer) {
        localStorage.removeItem('zl_updated_from_version');
        openModal();
      }
    } catch (_) {}
  })();
}

function initAutoUpdate() {
  if (!api.checkForUpdate) return;

  const overlay = document.getElementById('update-available-overlay');
  if (!overlay) return;

  const promptView = document.getElementById('update-prompt-view');
  const progressView = document.getElementById('update-progress-view');
  const readyView = document.getElementById('update-ready-view');
  const progressBar = document.getElementById('update-progress-bar');
  const progressPct = document.getElementById('update-progress-pct');
  const progressLabel = document.getElementById('update-progress-label');
  const readyCountdown = document.getElementById('update-ready-countdown');
  const readyOkayBtn = document.getElementById('btn-update-ready-okay');
  const readyReopenBtn = document.getElementById('btn-update-ready-reopen');
  const closeBtn = document.getElementById('btn-close-update-overlay');
  const noBtn = document.getElementById('btn-update-no');
  const yesBtn = document.getElementById('btn-update-yes');
  const relaunchToggle = document.getElementById('setting-update-relaunch');
  const virusTotalLink = document.getElementById('link-virustotal');
  const openFolderBtn = document.getElementById('btn-open-update-folder');
  const copyLinkBtn = document.getElementById('btn-copy-update-link');

  // Off by default — installing without relaunching lets people finish
  // whatever they're doing (or scan the freshly-swapped file) before the
  // new version actually starts.
  if (relaunchToggle) relaunchToggle.checked = false;

  const close = () => {
    overlay.classList.add('hidden');
    clearReadyCountdown();
  };
  closeBtn.addEventListener('click', close);
  noBtn.addEventListener('click', close);

  if (virusTotalLink) {
    virusTotalLink.addEventListener('click', async (e) => {
      e.preventDefault();
      const url = virusTotalLink.dataset.url;
      if (window.__TAURI__ && window.__TAURI__.shell && window.__TAURI__.shell.open) {
        await window.__TAURI__.shell.open(url);
      } else {
        window.open(url, '_blank');
      }
    });
  }

  if (openFolderBtn) {
    openFolderBtn.addEventListener('click', async () => {
      try {
        await api.openCurrentExeFolder();
      } catch (e) {
        showToast('Failed to open folder: ' + e, 'error');
      }
    });
  }

  if (copyLinkBtn) {
    copyLinkBtn.addEventListener('click', async () => {
      const url = pendingUpdate && pendingUpdate.url;
      if (!url) {
        showToast('No download link available yet', 'error');
        return;
      }
      try {
        await navigator.clipboard.writeText(url);
        showToast('Download link copied', 'success');
      } catch (e) {
        showToast('Failed to copy link: ' + e, 'error');
      }
    });
  }

  let pendingUpdate = null;
  let unlistenProgress = null;
  let downloadedUpdatePath = null;
  let readyCountdownTimer = null;

  const showUpdatePrompt = (update) => {
    pendingUpdate = update;
    document.getElementById('update-version-text').textContent = `v${update.version}`;
    document.getElementById('update-size-text').textContent =
      update.size_mb ? `${update.size_mb.toFixed(1)} MB` : 'size unknown';
    // "What's new" section — only shown when the manifest actually gave us
    // changelog bullets for this version; otherwise the prompt looks the
    // same as before (just version + size + actions).
    const changelogEl = document.getElementById('update-changelog');
    const changelogList = document.getElementById('update-changelog-list');
    const groups = Array.isArray(update.changelogs)
      ? update.changelogs
          .map((g) => ({ version: g.version, notes: (g.notes || []).filter(Boolean) }))
          .filter((g) => g.notes.length)
      : [];
    const legacyNotes = Array.isArray(update.changelog) ? update.changelog.filter(Boolean) : [];
    changelogList.innerHTML = '';
    if (groups.length) {
      // One block per missed version, newest first:
      //   ChangeLogs for 2.2.10:
      //   * note
      groups.forEach((g) => {
        const head = document.createElement('li');
        head.className = 'update-changelog-version';
        head.textContent = `ChangeLogs for ${g.version}:`;
        changelogList.appendChild(head);
        g.notes.forEach((note) => {
          const li = document.createElement('li');
          li.textContent = note;
          changelogList.appendChild(li);
        });
      });
      changelogEl.classList.remove('hidden');
    } else if (legacyNotes.length) {
      legacyNotes.forEach((note) => {
        const li = document.createElement('li');
        li.textContent = note;
        changelogList.appendChild(li);
      });
      changelogEl.classList.remove('hidden');
    } else {
      changelogEl.classList.add('hidden');
    }
    promptView.classList.remove('hidden');
    progressView.classList.add('hidden');
    readyView.classList.add('hidden');
    closeBtn.style.visibility = 'visible';
    overlay.classList.remove('hidden');
  };
  // Not forced: try zsync quietly and install it for the next launch.
  // Forced, or zsync not possible: show the normal update window.
  let backgroundUpdate = null;
  let updateDownloading = false;
  const downloadInManager = async (update, deltaOnly) => {
    const id = 'launcher-update';
    const title = `Launcher update v${update.version}`;
    updateDownloading = true;
    dlWidgetGeneric?.begin(id, title, deltaOnly ? 'Comparing with your version…' : 'Connecting…', { noCancel: true });
    let last = null;
    let speed = 0;
    let unlisten = null;
    let unlistenLog = null;
    try {
      unlistenLog = await listen('update-log', (event) => dlWidgetGeneric?.fileDone(id, event.payload, true));
      unlisten = await listen('update-download-progress', (event) => {
        const { downloaded_bytes: done, total_bytes: total } = event.payload || {};
        const now = Date.now();
        if (last && now - last.time < 500 && done !== total) return;
        if (last && now > last.time && done >= last.done) {
          const current = ((done - last.done) * 1000) / (now - last.time);
          speed = speed ? speed * 0.7 + current * 0.3 : current;
        }
        last = { time: now, done };
        dlWidgetGeneric?.update(id, title, 'Downloading', total ? (done / total) * 100 : null, {
          speed: fmtSpeed(speed),
          eta: total && speed ? fmtEta((total - done) / speed) : '—',
          downloaded: total ? `${fmtBytes(done)} / ${fmtBytes(total)}` : fmtBytes(done),
        });
      });
      const path = await api.downloadUpdate(update.url, update.full, deltaOnly);
      dlWidgetGeneric?.end(id, true, 'Update downloaded');
      return path;
    } catch (e) {
      dlWidgetGeneric?.fileDone(id, `Failed: ${e}`, false);
      dlWidgetGeneric?.end(id, false, 'Update download failed');
      throw e;
    } finally {
      updateDownloading = false;
      if (unlisten) unlisten();
      if (unlistenLog) unlistenLog();
    }
  };
  const isBusyForUpdateRestart = () => {
    if (updateDownloading) return true;
    if (activeDownloadInProgress || javaInstallInProgress || launchVerifyInProgress) return true;
    if (dlWidgetGeneric && typeof dlWidgetGeneric.busy === 'function' && dlWidgetGeneric.busy()) return true;
    if (Array.isArray(runningInstancesCache) && runningInstancesCache.some((i) => i.running)) return true;
    const playBtn = document.getElementById('btn-play');
    if (playBtn && playBtn.dataset && playBtn.dataset.launching === '1') return true;
    return false;
  };
  const waitForIdleAndApplyUpdate = () => {
    if (!api.applyStagedUpdate) return;
    let idleTimer = null;
    let lastInputAt = Date.now();
    let applying = false;
    const BUSY_RECHECK_MS = 5000;
    const events = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'];
    const cleanup = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      events.forEach((evt) => window.removeEventListener(evt, resetTimer, true));
    };
    const tryApply = async () => {
      if (applying) return;
      if (isBusyForUpdateRestart() || Date.now() - lastInputAt < UPDATE_IDLE_MS) {
        scheduleCheck(BUSY_RECHECK_MS);
        return;
      }
      applying = true;
      try {
        const applied = await api.applyStagedUpdate();
        if (applied !== false) {
          cleanup();
          return;
        }
      } catch (_) {
        // Keep waiting and retry if the backend deferred or hit a transient error.
      } finally {
        applying = false;
      }
      scheduleCheck(BUSY_RECHECK_MS);
    };
    const scheduleCheck = (delay) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(tryApply, delay);
    };
    const resetTimer = () => {
      lastInputAt = Date.now();
      scheduleCheck(UPDATE_IDLE_MS);
    };
    events.forEach((evt) => window.addEventListener(evt, resetTimer, { passive: true, capture: true }));
    scheduleCheck(UPDATE_IDLE_MS);
  };
  const runBackgroundUpdate = async (update) => {
    try {
      if (await api.stagedUpdate()) return;
      if (update.full) return showUpdatePrompt(update);
      let path;
      try {
        path = await downloadInManager(update, true);
      } catch (e) {
        return showUpdatePrompt(update);
      }
      await api.installUpdate(path, update.version);
      try {
        const cur = await api.getLauncherVersion();
        if (cur) localStorage.setItem('zl_updated_from_version', cur);
      } catch (_) {}
      waitForIdleAndApplyUpdate();
      showToast(`Update v${update.version} is ready. It will be used the next time you open the launcher.`, 'success');
    } catch (e) {
      console.error('Background update failed:', e);
      showUpdatePrompt(update);
    }
  };
  window.__ZL_autoUpdate = (update) => {
    if (!backgroundUpdate) {
      backgroundUpdate = runBackgroundUpdate(update).finally(() => { backgroundUpdate = null; });
    }
  };
  // A manual check must not start a second download on top of a background one.
  window.__ZL_showUpdatePrompt = async (update) => {
    if (backgroundUpdate || updateDownloading) return showToast('The update is already downloading in the background.', 'info');
    const staged = await api.stagedUpdate();
    if (staged) return showToast(`Update v${staged} is installed. Restart the launcher to use it.`, 'info');
    showUpdatePrompt(update);
  };

  const clearReadyCountdown = () => {
    if (readyCountdownTimer) { clearInterval(readyCountdownTimer); readyCountdownTimer = null; }
  };

  // Actually performs the swap (and optional restart) via the backend.
  // Called either automatically (relaunch toggle on, after the 5s window)
  // or manually from the ready view's buttons.
  const doInstall = async (relaunch) => {
    clearReadyCountdown();
    readyOkayBtn.disabled = true;
    readyReopenBtn.disabled = true;
    readyCountdown.classList.remove('hidden');
    readyCountdown.textContent = relaunch ? 'Reopening…' : 'Installing…';
    try {
      await api.installUpdate(downloadedUpdatePath, pendingUpdate.version);
      try {
        const cur = await api.getLauncherVersion();
        if (cur) localStorage.setItem('zl_updated_from_version', cur);
      } catch (_) {}
      if (relaunch) {
        await invoke('restart_into_update');
        return;
      }
      // Only reached when relaunch was off and the platform didn't need to
      // exit to finish the swap (Linux/macOS).
      readyCountdown.textContent = 'Update installed — restart the app to use the new version.';
      readyOkayBtn.disabled = false;
      readyOkayBtn.textContent = 'Close';
      readyReopenBtn.classList.add('hidden');
    } catch (e) {
      console.error('Update install failed:', e);
      readyCountdown.textContent = `Update failed: ${e}`;
      readyOkayBtn.disabled = false;
      readyReopenBtn.disabled = false;
    }
  };

  // Shown right after the download finishes. If "relaunch automatically"
  // is on, this counts down 5 seconds and then installs + restarts on its
  // own (Reopen Now still lets them skip the wait). If it's off, the
  // window just sits there until they click Okay (install, stay on the
  // old code until they restart it themselves) or Reopen Now (install and
  // restart immediately).
  const showUpdateReady = (relaunch) => {
    progressView.classList.add('hidden');
    readyView.classList.remove('hidden');
    closeBtn.style.visibility = 'hidden';
    readyOkayBtn.disabled = false;
    readyReopenBtn.disabled = false;
    readyReopenBtn.classList.remove('hidden');
    readyOkayBtn.textContent = 'Okay';

    if (relaunch) {
      let secondsLeft = 5;
      readyCountdown.classList.remove('hidden');
      readyCountdown.textContent = `Reopening automatically in ${secondsLeft}s…`;
      readyOkayBtn.classList.add('hidden');
      clearReadyCountdown();
      readyCountdownTimer = setInterval(() => {
        secondsLeft -= 1;
        if (secondsLeft <= 0) {
          clearReadyCountdown();
          doInstall(true);
          return;
        }
        readyCountdown.textContent = `Reopening automatically in ${secondsLeft}s…`;
      }, 1000);
    } else {
      readyCountdown.classList.add('hidden');
      readyOkayBtn.classList.remove('hidden');
    }
  };

  readyOkayBtn.addEventListener('click', () => {
    if (readyOkayBtn.textContent === 'Close') {
      close();
      return;
    }
    doInstall(false);
  });
  readyReopenBtn.addEventListener('click', () => doInstall(true));

  yesBtn.addEventListener('click', async () => {
    if (!pendingUpdate || updateDownloading) return;
    overlay.classList.add('hidden');
    try {
      downloadedUpdatePath = await downloadInManager(pendingUpdate, false);
      promptView.classList.add('hidden');
      overlay.classList.remove('hidden');
      showUpdateReady(!!(relaunchToggle && relaunchToggle.checked));
    } catch (e) {
      console.error('Update download failed:', e);
      showToast(`Update failed: ${e}. Try again from Settings.`, 'error');
    }
  });
}

// True while a drag that started inside the launcher is in flight. The OS
// reports it to our own window like any external file drag, so without this a
// card released back over the launcher would be "installed" from itself.
let nativeDragOutActive = false;

function startNativeFileDrag(paths, iconPath = '') {
  if (!Array.isArray(paths) || paths.length === 0) return Promise.resolve();
  const onEvent = new window.__TAURI__.core.Channel();
  onEvent.onmessage = () => {
    // Short delay so our own drag-drop event is handled (and ignored) first.
    setTimeout(() => { nativeDragOutActive = false; }, 150);
  };
  nativeDragOutActive = true;
  return invoke('plugin:drag|start_drag', {
    item: paths,
    image: iconPath || '',
    onEvent, // required by tauri-plugin-drag; omitting it rejects the call
  }).catch((err) => {
    nativeDragOutActive = false;
    console.warn('[drag] start_drag failed:', err);
    showToast('Drag failed: ' + err, 'error');
  });
}

// Small PNG of a screenshot card's thumbnail to show under the cursor (the
// full-size file would cover half the screen).
function dragThumbnail(card) {
  const img = card.querySelector('img');
  if (!img || !img.naturalWidth) return '';
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 128 / img.naturalWidth);
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  try { return canvas.toDataURL('image/png'); } catch (_) { return ''; }
}

function initNativeDragOut() {
  let dragState = null;

  const resetDrag = () => {
    dragState = null;
  };

  document.addEventListener('pointerup', resetDrag);
  document.addEventListener('pointercancel', resetDrag);

  const modsGrid = document.getElementById('mods-grid');
  if (modsGrid) {
    modsGrid.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, a, label, .toggle-switch, .mod-card-actions')) return;
      const card = e.target.closest('.mod-card[data-path], .screenshot-card[data-path], .world-card[data-path]');
      if (!card || !card.dataset.path) return;
      e.preventDefault();
      dragState = {
        type: 'manage',
        card,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
      };
    });
  }

  const discoverGrid = document.getElementById('discover-results');
  if (discoverGrid) {
    // A plain drag carries the project's web link (standard browser drag).
    // Shift+drag carries the downloadable file instead (native drag below).
    let pressedControl = false;
    discoverGrid.addEventListener('dragstart', (e) => {
      const card = e.target.closest?.('.discover-card');
      const hit = card && card._hit;
      const url = hit ? discoverProjectUrl(hit.project_id, hit.project_type, hit.slug) : '';
      if (!url || pressedControl) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.effectAllowed = 'copyLink';
      e.dataTransfer.setData('text/uri-list', url);
      e.dataTransfer.setData('text/plain', url);
      nativeDragOutActive = true; // ignore it if released over the launcher
    });
    discoverGrid.addEventListener('dragend', () => {
      setTimeout(() => { nativeDragOutActive = false; }, 150);
    });

    discoverGrid.addEventListener('pointerdown', (e) => {
      pressedControl = !!e.target.closest('button, input, select, a, label, .discover-version-select');
      if (e.button !== 0 || !e.shiftKey || pressedControl) return;
      const card = e.target.closest('.discover-card[data-project-id]');
      if (!card || !card.dataset.projectId) return;
      e.preventDefault();
      dragState = {
        type: 'discover',
        card,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
      };
    });
  }

  document.addEventListener('pointermove', async (e) => {
    if (!dragState || dragState.started) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (dx * dx + dy * dy < 64) return;

    dragState.started = true;
    const state = dragState;
    dragState = null;

    if (state.type === 'manage') {
      const card = state.card;
      let paths = [card.dataset.path];
      if (card.classList.contains('selected') && modsGrid) {
        const selectedPaths = Array.from(
          modsGrid.querySelectorAll('.mod-card.selected[data-path], .screenshot-card.selected[data-path], .world-card.selected[data-path]')
        ).map((c) => c.dataset.path).filter(Boolean);
        if (selectedPaths.length > 0) paths = selectedPaths;
      }
      const iconPath = card.classList.contains('screenshot-card') ? dragThumbnail(card) : '';
      await startNativeFileDrag(paths, iconPath);
      return;
    }

    if (state.type === 'discover') {
      const card = state.card;
      if (card.dataset.dragTempPath) {
        await startNativeFileDrag([card.dataset.dragTempPath], '');
        return;
      }
      if (card.dataset.dragPreparing === '1') return;
      card.dataset.dragPreparing = '1';
      try {
        const projectId = card.dataset.projectId;
        const title = card.dataset.title || projectId;
        showToast(`Preparing ${title} for drag…`, 'info');
        const versions = await api.discoverGetVersions(projectId, null, null);
        const ver = Array.isArray(versions) && versions[0];
        const file = ver && Array.isArray(ver.files) && (ver.files.find((f) => f.primary) || ver.files[0]);
        if (!file || !file.url) {
          showToast(`No downloadable file found for ${title}`, 'warning');
          return;
        }
        const tempPath = await api.discoverDownloadToTemp(file.url, file.filename || `${projectId}.jar`, null);
        if (tempPath) {
          card.dataset.dragTempPath = tempPath;
          showToast(`${title} ready — drag again to drop it`, 'success');
        }
      } catch (err) {
        showToast('Could not prepare project for drag: ' + err, 'error');
      } finally {
        delete card.dataset.dragPreparing;
      }
    }
  });
}

function updateAboutSystemInfo() {
  const versionEl = document.getElementById('about-info-version');
  const heroVer = document.getElementById('about-hero-version');
  const osEl = document.getElementById('about-info-os');
  const archEl = document.getElementById('about-info-arch');
  const setVersion = (v) => {
    if (versionEl) versionEl.textContent = v ? `v${v}` : 'Unknown';
    if (heroVer) heroVer.textContent = v ? `v${v}` : '';
  };

  api.getSystemInfo()
    .then((info) => {
      if (info) {
        setVersion(info.launcher_version);
        if (osEl) osEl.textContent = info.os_name || 'Linux';
        if (archEl) archEl.textContent = info.arch || 'x64 (Linux)';
      }
    })
    .catch(() => {
      // Fallback to browser navigator
      const ua = navigator.userAgent || '';
      const platform = navigator.platform || '';

      let osName = 'Linux';
      if (ua.includes('Win') || platform.includes('Win')) osName = 'Windows';
      else if (ua.includes('Mac') || platform.includes('Mac')) osName = 'macOS';
      else if (ua.includes('Linux') || platform.includes('Linux')) osName = 'Linux';

      let archName = `x64 (${osName})`;
      if (ua.includes('aarch64') || ua.includes('arm64') || platform.includes('arm')) {
        archName = `ARM64 (${osName})`;
      }

      if (osEl) osEl.textContent = osName;
      if (archEl) archEl.textContent = archName;
      api.getLauncherVersion().then(setVersion).catch(() => setVersion(''));
    });
}

// "Copy info" + "Website" buttons on the About panel.
function initAboutExtras() {
  const copyBtn = document.getElementById('btn-copy-system-info');
  if (copyBtn && !copyBtn.dataset.ready) {
    copyBtn.dataset.ready = '1';
    copyBtn.addEventListener('click', async () => {
      const get = id => ((document.getElementById(id) || {}).textContent || '').trim();
      const text = `Zero Launcher ${get('about-info-version')}\nOS: ${get('about-info-os')}\nArchitecture: ${get('about-info-arch')}`;
      try {
        await navigator.clipboard.writeText(text);
        showToast('Version and system info copied to the clipboard.', 'success', 'Copied');
        const label = copyBtn.querySelector('span');
        copyBtn.classList.add('is-done');
        if (label) label.textContent = 'Copied!';
        clearTimeout(copyBtn._doneTimer);
        copyBtn._doneTimer = setTimeout(() => {
          copyBtn.classList.remove('is-done');
          if (label) label.textContent = 'Copy info';
        }, 1500);
      } catch (_) {
        showToast('Could not copy to the clipboard.', 'warning');
      }
    });
  }
  const webBtn = document.getElementById('btn-open-website');
  if (webBtn && !webBtn.dataset.ready) {
    webBtn.dataset.ready = '1';
    const openWebsite = () => {
      const url = webBtn.dataset.url || 'https://zerolauncher.github.io/page/';
      invoke('open_url_in_browser', { url })
        .catch(e => showToast('Could not open the website: ' + e, 'error'));
    };
    webBtn.addEventListener('click', (e) => { e.stopPropagation(); openWebsite(); });
    const webRow = webBtn.closest('.about-row');
    if (webRow) {
      webRow.classList.add('is-link');
      webRow.addEventListener('click', openWebsite);
    }
  }
  const ghBtn = document.getElementById('btn-open-github');
  if (ghBtn && !ghBtn.dataset.ready) {
    ghBtn.dataset.ready = '1';
    const openGithub = () => {
      const url = ghBtn.dataset.url || 'https://github.com/MC7DZ/Zero-Launcher';
      invoke('open_url_in_browser', { url })
        .catch(e => showToast('Could not open GitHub: ' + e, 'error'));
    };
    ghBtn.addEventListener('click', (e) => { e.stopPropagation(); openGithub(); });
    const ghRow = ghBtn.closest('.about-row');
    if (ghRow) {
      ghRow.classList.add('is-link');
      ghRow.addEventListener('click', openGithub);
    }
  }
}

function initApiFailureTest() {
  const btn = document.getElementById('btn-api-failure-test');
  const out = document.getElementById('api-failure-status');
  if (!btn || !out) return;

  const render = async (on) => {
    btn.textContent = on ? 'Stop API failure test' : 'Start API failure test';
    out.textContent = 'Checking…';
    try {
      const list = await invoke('discover_api_status');
      const lines = list.map((s) => `${s.name}: ${s.state.toUpperCase()} (${s.detail})`);
      if (on) lines.unshift('Failure test is ON: the launcher is being made to fail.', 'Real status:');
      out.textContent = lines.join('\n');
    } catch (e) {
      out.textContent = `Status check failed: ${e}`;
    }
  };

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const on = !(await invoke('get_api_failure_test'));
      await invoke('set_api_failure_test', { enabled: on });
      await render(on);
    } finally {
      btn.disabled = false;
    }
  });

  invoke('get_api_failure_test').then((on) => {
    if (on) render(true);
  }).catch(() => {});
}

function initUpdateChecker() {
  initAboutExtras();
  initApiFailureTest();
  // Check on startup if enabled in settings
  if (settings && settings.auto_check_launcher_updates === true) {
    api.checkForUpdate()
      .then((update) => {
        if (!update) return;
        if (typeof window.__ZL_autoUpdate === 'function') {
          window.__ZL_autoUpdate(update);
        } else {
          console.error('showUpdatePrompt is not available (initAutoUpdate may not have run)');
        }
      })
      .catch((e) => {
        console.warn('Update check failed:', e);
      });
  }

  // Manual "Check now" button (Settings → About & Updates)
  const checkBtn = document.getElementById('btn-check-for-updates');
  const checkBtnIcon = document.getElementById('btn-check-for-updates-icon');
  const subtextEl = document.getElementById('about-update-subtext');
  const lastCheckedEl = document.getElementById('about-update-last-checked');
  const statusIconWrap = document.getElementById('about-status-icon-wrap');
  const statusLine = document.getElementById('about-update-status-line');
  const statusMsg = document.getElementById('about-update-status-msg');

  const formatLastCheckedTime = () => {
    const now = new Date();
    return `Last checked: Today at ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  };

  const setStatusLine = (type, msg) => {
    if (!statusLine || !statusMsg) return;
    statusLine.classList.remove('hidden', 'is-checking', 'is-uptodate', 'is-available', 'is-error');
    statusLine.classList.add(`is-${String(type).replace(/^is-/, '')}`);
    // Restart the slide-in so every new result animates, not just the first.
    statusLine.style.animation = 'none';
    void statusLine.offsetWidth;
    statusLine.style.animation = '';
    statusMsg.textContent = msg;
  };

  if (checkBtn) {
    checkBtn.addEventListener('click', async () => {
      checkBtn.disabled = true;
      if (checkBtnIcon) checkBtnIcon.classList.add('is-spinning');
      if (subtextEl) subtextEl.textContent = 'Checking for updates…';
      setStatusLine('is-checking', 'Checking for updates from server…');

      try {
        const update = await api.checkForUpdate();
        if (update) {
          if (subtextEl) subtextEl.textContent = `Update available — v${update.version}`;
          setStatusLine('is-available', `Update v${update.version} available! Click to review and install.`);
          if (statusIconWrap) {
            statusIconWrap.style.background = 'rgba(59, 130, 246, 0.15)';
            statusIconWrap.innerHTML = `
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#3b82f6" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>
              </svg>
            `;
          }
          if (typeof window.__ZL_showUpdatePrompt === 'function') {
            window.__ZL_showUpdatePrompt(update);
          } else {
            console.error('showUpdatePrompt is not available (initAutoUpdate may not have run)');
          }
        } else {
          const current = await api.getLauncherVersion().catch(() => null);
          if (subtextEl) subtextEl.textContent = current ? `You're up to date (v${current})` : "You're up to date";
          setStatusLine('is-uptodate', 'You are running the latest version of Zero Launcher.');
          if (statusIconWrap) {
            statusIconWrap.style.background = 'rgba(34, 197, 94, 0.12)';
            statusIconWrap.innerHTML = `
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#22c55e" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
              </svg>
            `;
          }
        }
        if (lastCheckedEl) lastCheckedEl.textContent = formatLastCheckedTime();
      } catch (e) {
        console.error('Manual update check failed:', e);
        const detail = (e && (e.message || e.toString())) || 'Unknown error';
        if (subtextEl) subtextEl.textContent = 'Could not check for updates.';
        setStatusLine('is-error', `Unable to reach update servers: ${detail}`);
        if (statusIconWrap) {
          statusIconWrap.style.background = 'rgba(239, 68, 68, 0.15)';
          statusIconWrap.innerHTML = `
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>
            </svg>
          `;
        }
      } finally {
        checkBtn.disabled = false;
        if (checkBtnIcon) checkBtnIcon.classList.remove('is-spinning');
      }
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════
// CRASH DIALOG
//
// Listens for the backend's "game-crashed" event (emitted from
// crash_analysis.rs whenever an instance's process exits in a way that
// looks like a real crash rather than a normal quit) and shows a
// system-error-style dialog with a diagnosis and one-click fixes: disabling
// or removing a culprit/duplicate mod, deleting a stale cache folder
// (e.g. Fabric's `.fabric` remap cache), opening a search for a missing
// dependency or mod update, or bumping allocated memory.
// ═══════════════════════════════════════════════════════════════════════

function initLaunchVerifyStatus() {
  if (!api.onLaunchVerifyStatus) return;
  const textEl = document.getElementById('play-status-text');
  const panelEl = document.getElementById('play-status-panel');
  if (!textEl) return;

  api.onLaunchVerifyStatus((event) => {
    const p = event.payload;
    launchVerifyInProgress = !!p.active;
    if (p.active) {
      lastDownloadActivityTime = Date.now();
    }
    // Only show the line while it's for whichever instance is currently
    // selected — a verify pass for a different (background) launch
    // shouldn't repaint text next to a Play button for something else.
    if (p.active && p.version_id === selectedInstanceId) {
      textEl.textContent = p.message || 'Checking files…';
      textEl.classList.remove('hidden');
      if (panelEl) panelEl.classList.remove('hidden');
    } else if (!p.active && p.version_id === selectedInstanceId) {
      textEl.classList.add('hidden');
      if (panelEl) panelEl.classList.add('hidden');
    }
  });

  listen('toast-notification', (event) => {
    const p = event.payload;
    if (p && p.message) {
      showToast(p.message, p.type || 'info', p.title);
    }
  });
}

function initCrashDialog() {
  if (!api.onGameCrashed) return;
  api.onGameCrashed((event) => {
    invoke('take_pending_crash_report').catch(() => {}); // shown now, don't repeat it
    showCrashDialog(event.payload);
  });
  // A crash from while the launcher was closed to tray.
  invoke('take_pending_crash_report').then(showCrashDialog).catch(() => {});
}

function showCrashDialog(report) {
  if (!report) return;
  const name = report.instance_name || report.version_id || 'Your game';
  const versionId = report.version_id;
  if (settings && settings.open_log_when_crash && versionId && api.openInstanceConsoleWindow) {
    api.openInstanceConsoleWindow(versionId, name).catch((e) => {
      console.error('Failed to open instance console window:', e);
    });
  }
  const actions = [];
  if (versionId && api.openInstanceConsoleWindow) {
    actions.push({
      label: 'Open Logs',
      onClick: async () => {
        try {
          await api.openInstanceConsoleWindow(versionId, name);
        } catch (e) {
          console.error('Failed to open instance console window:', e);
        }
      },
    });
  }
  showToast(
    `${name} crashed (this might be wrong)`,
    'error',
    'Game Crashed',
    actions
  );
}

// Above this many affected mods, listing every single one starts to feel
// like spam rather than something useful to review — so we collapse straight
// to one "fix everything" button instead of a per-item list.
const CRASH_GROUP_LIST_THRESHOLD = 6;

function crashGroupCardCopy(category, count) {
  if (category === 'incompatible_mods') {
    return {
      title: 'Disable incompatible mods',
      detail: `These ${count} mods appear incompatible with this Minecraft/loader version:`,
      detailCollapsed: `${count} installed mods appear incompatible with this Minecraft/loader version.`,
      bulkLabel: `Disable all ${count}`,
    };
  }
  if (category === 'minecraft_version_mismatch') {
    return {
      title: 'Or: disable the incompatible mods instead',
      detail: `If you'd rather not change your Minecraft version, these ${count} mods can be disabled instead:`,
      detailCollapsed: `If you'd rather not change your Minecraft version, ${count} mods can be disabled instead.`,
      bulkLabel: `Disable all ${count}`,
    };
  }
  if (category === 'duplicate_mod') {
    return {
      title: 'Remove duplicate mods',
      detail: `These ${count} mod files look like duplicates of each other:`,
      detailCollapsed: `${count} mod files look like duplicates of each other.`,
      bulkLabel: `Remove all ${count}`,
    };
  }
  if (category === 'missing_dependency') {
    return {
      title: 'Install missing mods',
      detail: `This modpack needs these ${count} mods installed as well:`,
      detailCollapsed: `This modpack needs ${count} more mods installed.`,
      bulkLabel: `Install all ${count}`,
    };
  }
  if (category === 'mod_version_mismatch') {
    return {
      title: 'Disable mods built for a different version',
      detail: `These ${count} mods reference game internals that don't exist in this Minecraft version:`,
      detailCollapsed: `${count} mods reference game internals that don't exist in this Minecraft version.`,
      bulkLabel: `Disable all ${count}`,
    };
  }

  return {
    title: 'Disable these mods',
    detail: `${count} mods are involved:`,
    detailCollapsed: `${count} mods are involved.`,
    bulkLabel: `Disable all ${count}`,
  };
}

function buildGroupedModFixCard(category, groupFixes) {
  const copy = crashGroupCardCopy(category, groupFixes.length);
  const showList = groupFixes.length <= CRASH_GROUP_LIST_THRESHOLD;

  const row = document.createElement('div');
  row.className = 'crash-fix crash-fix-group';

  const info = document.createElement('div');
  info.className = 'crash-fix-info';

  const label = document.createElement('div');
  label.className = 'crash-fix-label';
  label.textContent = copy.title;

  const detail = document.createElement('div');
  detail.className = 'crash-fix-detail';
  detail.textContent = showList ? copy.detail : copy.detailCollapsed;

  info.appendChild(label);
  info.appendChild(detail);

  // Few mods: show each one with its own button, same as before.
  // Many mods: skip the list entirely, just offer the bulk button below —
  // scrolling through 40+ near-identical rows isn't actually useful.
  let list = null;
  if (showList) {
    list = document.createElement('div');
    list.className = 'crash-fix-mod-list';

    groupFixes.forEach(fix => {
      const item = document.createElement('div');
      item.className = 'crash-fix-mod-row';

      const name = document.createElement('span');
      name.className = 'crash-fix-mod-name';
      name.textContent = fix.mod_name || fix.label || 'Unknown mod';

      const btn = document.createElement('button');
      btn.className = 'btn-secondary btn-xs';
      btn.textContent = crashFixButtonText(fix.kind);
      btn.addEventListener('click', async () => {
        try {
          await applyCrashFix(fix);
          item.classList.add('crash-fix-mod-done');
          btn.textContent = 'Done ✓';
        } catch (e) {
          showToast('Fix failed: ' + e, 'error');
        }
      });

      item.appendChild(name);
      item.appendChild(btn);
      list.appendChild(item);
    });

    info.appendChild(list);
  }

  const actionCol = document.createElement('div');
  actionCol.className = 'crash-fix-action';
  const bulkBtn = document.createElement('button');
  bulkBtn.className = 'btn-secondary btn-sm';
  bulkBtn.textContent = copy.bulkLabel;
  bulkBtn.addEventListener('click', async () => {
    bulkBtn.disabled = true;
    bulkBtn.textContent = 'Working…';
    let failed = 0;
    if (list) {
      // Per-item rows are already wired up to applyCrashFix — reuse them
      // so the UI (checkmarks, per-row error toasts) stays in sync.
      for (const modRow of list.querySelectorAll('.crash-fix-mod-row:not(.crash-fix-mod-done) button')) {
        modRow.click();
        await new Promise(r => setTimeout(r, 60));
      }
    } else {
      // No per-item rows were rendered (too many mods) — apply every fix
      // directly instead.
      for (const fix of groupFixes) {
        try {
          await applyCrashFix(fix);
        } catch (e) {
          failed++;
        }
      }
    }
    bulkBtn.textContent = failed ? `Done, ${failed} failed` : 'Done ✓';
    row.classList.add('crash-fix-done');
  });
  actionCol.appendChild(bulkBtn);

  row.appendChild(info);
  row.appendChild(actionCol);
  return row;
}

function buildSingleFixCard(fix) {
  const row = document.createElement('div');
  row.className = 'crash-fix';

  const info = document.createElement('div');
  info.className = 'crash-fix-info';
  const label = document.createElement('div');
  label.className = 'crash-fix-label';
  label.textContent = fix.label || '';
  const detail = document.createElement('div');
  detail.className = 'crash-fix-detail';
  detail.textContent = fix.detail || '';
  info.appendChild(label);
  info.appendChild(detail);

  const actionCol = document.createElement('div');
  actionCol.className = 'crash-fix-action';

  if (fix.kind !== 'info') {
    const btn = document.createElement('button');
    btn.className = 'btn-secondary btn-sm';
    btn.textContent = crashFixButtonText(fix.kind);
    btn.addEventListener('click', async () => {
      try {
        await applyCrashFix(fix);
        row.classList.add('crash-fix-done');
        btn.textContent = 'Done ✓';
      } catch (e) {
        showToast('Fix failed: ' + e, 'error');
      }
    });
    actionCol.appendChild(btn);
  }

  row.appendChild(info);
  row.appendChild(actionCol);
  return row;
}

function crashFixButtonText(kind) {
  switch (kind) {
    case 'disable_mod': return 'Disable';
    case 'delete_mod': return 'Remove';
    case 'install_mod': return 'Install';
    case 'update_mod': return 'Update';
    case 'delete_folder': return 'Delete folder';
    case 'open_url': return 'Open';
    case 'increase_memory': return 'Open Settings';
    default: return 'Apply';
  }
}

async function applyCrashFix(fix) {
  switch (fix.kind) {
    case 'disable_mod': {
      if (!fix.mod_path) return;
      await api.toggleMod(null, fix.mod_path, false);
      showToast(`Disabled ${fix.mod_name || 'mod'}`, 'success');
      return;
    }
    case 'delete_mod': {
      if (!fix.mod_path) return;
      await api.deleteMod(null, fix.mod_path);
      showToast(`Removed ${fix.mod_name || 'mod file'}`, 'success');
      return;
    }
    case 'install_mod': {
      if (!fix.mod_name) return;
      const overlay = document.getElementById('crash-overlay');
      const versionId = overlay && overlay.dataset.versionId;
      const inst = versionId ? getInstances().find(i => i.version_id === versionId) : null;
      const directory = inst ? inst.directory : null;
      const loaderFilter = inst && inst.loader ? inst.loader.toLowerCase() : null;
      const gameVersion = inst && inst.minecraft_version ? inst.minecraft_version : null;

      if (!directory) {
        // Can't resolve where to put the file — fall back to just opening
        // the Modrinth search so the user can grab it manually.
        if (fix.url) {
          if (window.__TAURI__ && window.__TAURI__.shell && window.__TAURI__.shell.open) {
            await window.__TAURI__.shell.open(fix.url);
          } else {
            window.open(fix.url, '_blank');
          }
        }
        return;
      }

      try {
        const res = await api.discoverSearch(fix.mod_name, 'mod', loaderFilter, gameVersion, null, null, null, false, 1, 1);
        const hit = res && res.hits && res.hits[0];
        if (!hit) throw new Error('not found on Modrinth');

        const versions = await api.discoverGetVersions(hit.project_id, loaderFilter, gameVersion);
        const latest = versions && versions[0];
        if (!latest) throw new Error('no matching version for this Minecraft/loader');

        const primary = (latest.files || []).find(f => f.primary) || (latest.files || [])[0];
        if (!primary) throw new Error('no downloadable file on that version');

        await api.discoverDownload(directory, 'mod', primary.url, primary.filename);
        showToast(`Installed ${hit.title || fix.mod_name}`, 'success');
      } catch (e) {
        // Auto-install couldn't pin an exact match (wrong version, not on
        // Modrinth, etc.) — open the search page instead so it's never a
        // dead end for the user.
        showToast(`Couldn't auto-install ${fix.mod_name} (${e.message || e}) — opening Modrinth search instead`, 'error');
        if (fix.url) {
          if (window.__TAURI__ && window.__TAURI__.shell && window.__TAURI__.shell.open) {
            await window.__TAURI__.shell.open(fix.url);
          } else {
            window.open(fix.url, '_blank');
          }
        }
      }
      return;
    }
    case 'update_mod': {
      if (!fix.mod_name) return;
      const overlay = document.getElementById('crash-overlay');
      const versionId = overlay && overlay.dataset.versionId;
      const inst = versionId ? getInstances().find(i => i.version_id === versionId) : null;
      const directory = inst ? inst.directory : null;
      const loaderFilter = inst && inst.loader ? inst.loader.toLowerCase() : null;
      const gameVersion = inst && inst.minecraft_version ? inst.minecraft_version : null;

      const openFallbackUrl = async () => {
        if (!fix.url) return;
        if (window.__TAURI__ && window.__TAURI__.shell && window.__TAURI__.shell.open) {
          await window.__TAURI__.shell.open(fix.url);
        } else {
          window.open(fix.url, '_blank');
        }
      };

      if (!directory) {
        await openFallbackUrl();
        return;
      }

      try {
        const res = await api.discoverSearch(fix.mod_name, 'mod', loaderFilter, gameVersion, null, null, null, false, 1, 1);
        const hit = res && res.hits && res.hits[0];
        if (!hit) throw new Error('not found on Modrinth');

        const versions = await api.discoverGetVersions(hit.project_id, loaderFilter, gameVersion);
        const latest = versions && versions[0];
        if (!latest) throw new Error('no matching version for this Minecraft/loader');

        const primary = (latest.files || []).find(f => f.primary) || (latest.files || [])[0];
        if (!primary) throw new Error('no downloadable file on that version');

        await api.discoverDownload(directory, 'mod', primary.url, primary.filename);

        // Remove the old jar so we don't end up with two versions of the
        // same mod both enabled at once.
        if (fix.mod_path && fix.mod_path !== primary.filename) {
          try {
            await api.deleteMod(directory, fix.mod_path);
          } catch (e) {
            console.error('Failed to remove old version after update', fix.mod_path, e);
          }
        }

        showToast(`Updated ${hit.title || fix.mod_name}`, 'success');
      } catch (e) {
        showToast(`Couldn't auto-update ${fix.mod_name} (${e.message || e}) — opening Modrinth search instead`, 'error');
        await openFallbackUrl();
      }
      return;
    }
    case 'delete_folder': {
      const overlay = document.getElementById('crash-overlay');
      const gameDir = getInstanceGameDir(overlay && overlay.dataset.versionId);
      if (!fix.folder || !gameDir) return;
      await api.deleteInstanceSubpath(gameDir, fix.folder);
      showToast(`Deleted ${fix.folder} — it will be regenerated next launch`, 'success');
      return;
    }
    case 'open_url': {
      if (!fix.url) return;
      if (window.__TAURI__ && window.__TAURI__.shell && window.__TAURI__.shell.open) {
        await window.__TAURI__.shell.open(fix.url);
      } else {
        window.open(fix.url, '_blank');
      }
      return;
    }
    case 'increase_memory': {
      document.getElementById('crash-overlay').classList.add('hidden');
      const settingsTabBtn = document.querySelector('[data-tab="settings"]');
      if (settingsTabBtn) settingsTabBtn.click();
      return;
    }
    default:
      return;
  }
}

// Looks up the instance's on-disk directory from the cached instance list,
// used by the "delete stale cache folder" fix which needs an absolute path
// to scope its deletion to.
function getInstanceGameDir(versionId) {
  if (!versionId) return null;
  const inst = getInstances().find((i) => i.version_id === versionId);
  return inst ? inst.directory : null;
}

// ══════════════════════════════════════════════════════════════════
// CUSTOM CONTEXT MENU (Lightweight & WebKitGTK Optimized)
// ══════════════════════════════════════════════════════════════════
// showCustomMenu()/closeCustomMenu() are the shared rendering/positioning
// engine — used both by the global right-click handler below and by any
// plain button that wants a small dropdown (e.g. the Discover modpack
// card's 3-dot menu) instead of duplicating this per call site.
function closeCustomMenu() {
  const menuEl = document.getElementById('custom-context-menu');
  const itemsContainer = document.getElementById('ctx-menu-items');
  if (menuEl && !menuEl.classList.contains('hidden')) {
    menuEl.classList.add('hidden');
    if (itemsContainer) itemsContainer.innerHTML = '';
  }
}

// Line icons for the menu, picked by the start of each label.
const CTX_ICON_PATHS = [
  [/^Play/, '<path d="M7 4.5 19 12 7 19.5Z"/>'],
  [/^Copy/, '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>'],
  [/^Check/, '<path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5"/>'],
  [/^(Update|Install)/, '<path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/>'],
  [/^Open/, '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'],
  [/^Disable/, '<circle cx="12" cy="12" r="8"/><path d="M6.5 6.5l11 11"/>'],
  [/^Enable/, '<path d="M5 12.5l4.5 4.5L19 7.5"/>'],
  [/^Delete/, '<path d="M4 7h16M10 7V4h4v3M6.5 7l1 13h9l1-13"/>'],
  [/^Reload/, '<path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v5h5"/>'],
  [/^Inspect/, '<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>'],
];
function ctxIconSvg(label) {
  const hit = CTX_ICON_PATHS.find(([re]) => re.test(label));
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${hit ? hit[1] : '<circle cx="12" cy="12" r="2"/>'}</svg>`;
}

// items: [{ type: 'item', label, onClick, isPrimary, isDanger } | { type: 'divider' }]
function showCustomMenu(x, y, items) {
  const menuEl = document.getElementById('custom-context-menu');
  const itemsContainer = document.getElementById('ctx-menu-items');
  if (!menuEl || !itemsContainer) return;

  itemsContainer.innerHTML = '';
  items.forEach((item, index) => {
    if (item.type === 'divider') {
      const div = document.createElement('div');
      div.className = 'ctx-divider';
      itemsContainer.appendChild(div);
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item' + (item.isPrimary ? ' ctx-primary' : '') + (item.isDanger ? ' ctx-danger' : '');
      btn.style.setProperty('--ctx-i', Math.min(index, 8));
      btn.innerHTML = `<span class="ctx-icon">${ctxIconSvg(item.label)}</span><span class="ctx-label"></span>`;
      btn.querySelector('.ctx-label').textContent = item.label;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeCustomMenu();
        item.onClick();
      });
      itemsContainer.appendChild(btn);
    }
  });

  // Show menu element before computing offset sizes
  menuEl.classList.remove('hidden');

  // Position using real measured dimensions (measured after display so sizes are known)
  menuEl.style.left = '0px';
  menuEl.style.top = '0px';
  const menuWidth  = menuEl.offsetWidth  || 230;
  const menuHeight = menuEl.offsetHeight || (items.length * 32 + 16);
  const margin = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const posX = Math.min(x, vw - menuWidth  - margin);
  const posY = Math.min(y, vh - menuHeight - margin);

  menuEl.style.left = `${Math.max(margin, posX)}px`;
  menuEl.style.top  = `${Math.max(margin, posY)}px`;
  // Grow out of the corner nearest the pointer.
  menuEl.style.transformOrigin = `${posX < x ? 'right' : 'left'} ${posY < y ? 'bottom' : 'top'}`;
}

// Menu entries for one mod/pack card — used by right-click.
function buildModCardMenuItems(modCard) {
  const items = [];
  const addItem = (label, onClick, { isPrimary = false, isDanger = false } = {}) => {
    items.push({ type: 'item', label, onClick, isPrimary, isDanger });
  };
  const kind = contentKindLabel(modCard._type || 'mod');
  const kindCap = kind.replace(/\b\w/g, c => c.toUpperCase());
  const modPath = modCard.dataset.path;
  const mod = modCard._mod;
  const hasUpdate = modPath && modUpdateInfo && modUpdateInfo.has(modPath);

  if (hasUpdate) {
    addItem(`Update ${kindCap}`, () => {
      const updateBtn = modCard.querySelector('.btn-update-mod');
      if (updateBtn) updateBtn.click();
    }, { isPrimary: true });
  }

  if (!(mod && mod._isModpackMod)) {
    addItem(`Check for ${kindCap} Updates`, () => checkUpdatesForPaths([modPath]), { isPrimary: !hasUpdate });
  }

  const isEnabled = mod ? mod.enabled : !modCard.classList.contains('disabled');
  addItem(isEnabled ? 'Disable' : 'Enable', () => {
    const toggleInput = modCard.querySelector('.mod-toggle-input');
    if (toggleInput) {
      toggleInput.checked = !toggleInput.checked;
      toggleInput.dispatchEvent(new Event('change'));
    }
  });

  addItem('Delete', async () => {
    const modLabel = (mod ? mod.name || mod.file_name : null) || `this ${kind}`;
    const proceed = await showConfirmDialog({
      type: 'delete',
      title: `Delete ${kindCap}`,
      message: `Are you sure you want to delete "${modLabel}"?`,
      confirmText: 'Delete',
      isDanger: true,
    });
    if (!proceed) return;
    const targetInstance = getModsTargetInstance();
    const dir = (targetInstance ? (targetInstance.directory || settings.game_directory) : (settings ? settings.game_directory : ''));
    
    try {
      await api.deleteMod(dir, modPath);
      modCard.remove();
      updateModsCount();
      updateDeleteSelectedState();
      showToast(`${kindCap} deleted`, 'success');
    } catch (e) {
      // Backend message already explains locked files (e.g. game running).
      showToast(String(e), 'error');
    }
  }, { isDanger: true });
  return items;
}

function initCustomContextMenu() {
  const menuEl = document.getElementById('custom-context-menu');
  const itemsContainer = document.getElementById('ctx-menu-items');
  if (!menuEl || !itemsContainer) return;

  // A right-click outside an open menu only closes it. Remember that the menu
  // was open here, because the pointerdown dismiss handlers (registered
  // below) have already closed it by the time `contextmenu` fires.
  let dismissingRightClick = false;
  window.addEventListener('pointerdown', (e) => {
    const isRightClick = e.button === 2 || (e.button === 0 && e.ctrlKey);
    dismissingRightClick = isRightClick && !menuEl.classList.contains('hidden') && !menuEl.contains(e.target);
  }, true);

  // Prevent default browser context menu everywhere and render custom items
  document.addEventListener('contextmenu', (e) => {
    // Let the titlebar handle its own context menu independently
    if (e.target.closest('#custom-titlebar')) return;
    e.preventDefault();

    if (dismissingRightClick) {
      dismissingRightClick = false;
      closeCustomMenu();
      return;
    }

    const mouseX = e.clientX;
    const mouseY = e.clientY;

    const instanceCard = e.target.closest('.instance-card');
    const modCard = e.target.closest('.mod-card');
    const discoverCard = e.target.closest('.discover-card');

    const items = [];

    const addItem = (label, onClick, { isPrimary = false, isDanger = false } = {}) => {
      items.push({ type: 'item', label, onClick, isPrimary, isDanger });
    };
    const addDivider = () => {
      if (items.length > 0 && items[items.length - 1].type !== 'divider') {
        items.push({ type: 'divider' });
      }
    };

    // The custom menu below replaces the browser's native one everywhere
    // (see the preventDefault above), which also silently swallowed the
    // native "Copy" entry — so selecting log text (in the Logs tab or the
    // instance console) had no way to actually get copied. Add it back
    // explicitly whenever there's an active text selection.
    const selectedText = window.getSelection()?.toString() || '';
    if (selectedText.trim()) {
      addItem('Copy', () => {
        navigator.clipboard.writeText(selectedText).catch(() => {});
      }, { isPrimary: true });
      addDivider();
    }

    if (instanceCard) {
      const versionId = instanceCard.dataset.versionId;
      if (versionId) {
        addItem('Play', async () => {
          selectInstance(versionId);
          if (typeof window.launchSelectedInstance === 'function') {
            await window.launchSelectedInstance(false);
          } else {
            document.getElementById('btn-play')?.click();
          }
        }, { isPrimary: true });

        addItem('Play Offline', async () => {
          selectInstance(versionId);
          if (typeof window.launchSelectedInstance === 'function') {
            await window.launchSelectedInstance(true);
          }
        });

        addItem('Open Content', () => {
          selectInstance(versionId);
          const modsTab = document.querySelector('.pill-tab[data-tab="mods"]');
          if (modsTab) modsTab.click();
        });

        addItem('Open Folder', async () => {
          selectInstance(versionId);
          const inst = getInstances().find(i => i.version_id === versionId);
          const dir = (inst && inst.directory) || (settings && settings.game_directory) || null;
          try {
            await api.openInstanceFolder(dir);
          } catch (e) {
            showToast('Failed to open folder: ' + e, 'error');
          }
        });
      }
    } else if (modCard) {
      items.push(...buildModCardMenuItems(modCard));
    } else if (discoverCard) {
      const hit = discoverCard._hit;
      addItem('Install', () => {
        const downloadBtn = discoverCard.querySelector('.discover-download-btn');
        if (downloadBtn) {
          downloadBtn.click();
        } else if (hit) {
          const versionSelect = discoverCard.querySelector('.discover-version-select');
          downloadDiscoverSelection(hit, versionSelect, null);
        }
      }, { isPrimary: true });
    }

    // Always include global Reload and Inspect at the bottom
    addDivider();

    addItem('Reload Launcher', () => {
      reloadLauncher();
    });

    addItem('Inspect', () => {
      if (api.openDevtools) {
        api.openDevtools().catch(() => {});
      }
    });

    // Render + position via the shared helper.
    showCustomMenu(mouseX, mouseY, items);
  });

  // Global dismiss handlers on any outside interaction
  window.addEventListener('pointerdown', (e) => {
    if (!menuEl.classList.contains('hidden') && !menuEl.contains(e.target)) {
      closeCustomMenu();
    }
  }, true);

  window.addEventListener('mousedown', (e) => {
    if (!menuEl.classList.contains('hidden') && !menuEl.contains(e.target)) {
      closeCustomMenu();
    }
  }, true);

  window.addEventListener('wheel', (e) => {
    if (!menuEl.classList.contains('hidden') && !menuEl.contains(e.target)) {
      closeCustomMenu();
    }
  }, { capture: true, passive: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menuEl.classList.contains('hidden')) {
      closeCustomMenu();
    }
  });

  window.addEventListener('resize', closeCustomMenu);
  window.addEventListener('blur', closeCustomMenu);
}


// ── Perf: pause every CSS animation while the window is hidden/minimised ──
// (47 infinite animations otherwise keep burning CPU/GPU in the background.)
(function () {
  const root = document.documentElement;
  const sync = () => root.classList.toggle('zl-hidden', document.hidden);
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('blur', () => root.classList.add('zl-hidden'));
  window.addEventListener('focus', sync);
  sync();
})();
