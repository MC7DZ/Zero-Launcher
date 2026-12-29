// Saved skins: picture-based de-duplication and each skin's arm model.
import { loadImage, loadSkinToCanvas, inferModelType } from 'skinview-utils';

const MODELS_KEY = 'zero_skin_models';

function readModels() {
  try { return JSON.parse(localStorage.getItem(MODELS_KEY)) || {}; } catch (_) { return {}; }
}

/// 'slim', 'classic', or null if the player never chose.
export function getSkinModel(id) {
  return (id && readModels()[id]) || null;
}

export function setSkinModel(id, model) {
  const models = readModels();
  models[id] = model;
  try { localStorage.setItem(MODELS_KEY, JSON.stringify(models)); } catch (_) {}
}

/// A short fingerprint of the decoded pixels, so the same picture matches even
/// when the two PNG files are encoded differently.
async function pictureKey(url) {
  const img = await loadImage(url);
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, img.width, img.height);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < data.length; i++) {
    a = Math.imul(a ^ data[i], 16777619) >>> 0;
    b = Math.imul(b ^ data[i], 2246822519) >>> 0;
  }
  return `${img.width}x${img.height}:${a.toString(16)}${b.toString(16)}`;
}

let queue = Promise.resolve();

/// Deletes skins whose picture is already saved. `keepPaths` win; otherwise the
/// oldest file is kept. Unreadable files are left alone.
export function dedupeSkins(api, toUrl, keepPaths = []) {
  // One pass at a time: two running together could each delete the other's copy.
  const run = queue.catch(() => {}).then(() => removeDuplicates(api, toUrl, keepPaths));
  queue = run;
  return run;
}

async function removeDuplicates(api, toUrl, keepPaths) {
  const all = await api.listSkins();
  const rank = (s) => {
    const i = keepPaths.indexOf(s.path);
    return i === -1 ? keepPaths.length : i;
  };
  const ordered = [...all].sort((x, y) => rank(x) - rank(y) || x.modified - y.modified);
  const byKey = new Map();
  const survivorOf = new Map();
  const removed = new Set();
  const keyOf = new Map();
  for (const skin of ordered) {
    let key;
    try { key = await pictureKey(toUrl(skin.path)); } catch (_) { continue; }
    keyOf.set(skin.path, key);
    const original = byKey.get(key);
    if (!original) {
      byKey.set(key, skin);
      continue;
    }
    survivorOf.set(skin.path, original);
    try {
      await api.deleteSkin(skin.path);
      removed.add(skin.path);
      forgetSkin(skin.id);
    } catch (_) {}
  }
  return { skins: all.filter((s) => !removed.has(s.path)), survivorOf, keyOf };
}

/// The chosen model, or the one detected from the picture.
export async function resolveSkinModel(id, url) {
  const chosen = getSkinModel(id);
  if (chosen) return chosen;
  const canvas = document.createElement('canvas');
  loadSkinToCanvas(canvas, await loadImage(url));
  return inferModelType(canvas) === 'slim' ? 'slim' : 'classic';
}

const NAMES_KEY = 'zero_skin_names';

function readNames() {
  try { return JSON.parse(localStorage.getItem(NAMES_KEY)) || {}; } catch (_) { return {}; }
}

function writeNames(names) {
  try { localStorage.setItem(NAMES_KEY, JSON.stringify(names)); } catch (_) {}
}

const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/// Puts custom names on the listed skins, numbering any that would repeat.
export function applySkinNames(skins) {
  const names = readNames();
  const taken = skins.filter((s) => names[s.id]).map((s) => names[s.id]);
  return skins.map((skin) => {
    if (names[skin.id]) return { ...skin, name: names[skin.id] };
    let name = skin.name || skin.id;
    for (let n = 2; taken.some((t) => same(t, name)); n++) name = `${skin.name || skin.id} ${n}`;
    taken.push(name);
    return { ...skin, name };
  });
}

/// Returns false (and changes nothing) if another skin already has that name.
export function renameSkin(skins, id, newName) {
  if (skins.some((s) => s.id !== id && same(s.name, newName))) return false;
  writeNames({ ...readNames(), [id]: newName.trim() });
  return true;
}

/// Drops the saved name and model of a deleted skin, as its id can be reused.
export function forgetSkin(id) {
  const names = readNames();
  delete names[id];
  writeNames(names);
  const models = readModels();
  delete models[id];
  try { localStorage.setItem(MODELS_KEY, JSON.stringify(models)); } catch (_) {}
}
