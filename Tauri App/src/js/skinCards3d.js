// 3D previews for the Dressing Room cards.
// Browsers cap live WebGL contexts, so ONE offscreen renderer draws every card
// in turn and the result is copied onto that card's ordinary 2D canvas.
import {
  WebGLRenderer, Scene, PerspectiveCamera, AmbientLight, PointLight, Group,
  CanvasTexture, NearestFilter, ColorManagement, LinearSRGBColorSpace,
} from 'three';
import { loadSkinToCanvas, loadCapeToCanvas, inferModelType, loadImage } from 'skinview-utils';
import { PlayerObject } from 'skin3d';

const WIDTH = 200;
const HEIGHT = 256;
const FRAME_MS = 1000 / 30;
const RETURN_DELAY_MS = 1000;
const PITCH_LIMIT = 1.1;
const FADE_MS = 520;
const HOLD_MS = 700; // how long the 3D view stays after the pointer leaves
// Cape cameras sit a little to the left of the player.
const CAM_LEFT = -0.3;

const items = new Set();
let renderer, scene, camera, raf = null, last = 0;

function setup() {
  if (renderer) return;
  ColorManagement.enabled = false; // same colours as the main standee
  renderer = new WebGLRenderer({ antialias: true, alpha: true });
  // Textures are used as-is, so the output must not be gamma-encoded again
  // (that is what made skins look pale and whitish).
  renderer.outputColorSpace = LinearSRGBColorSpace;
  renderer.setSize(WIDTH, HEIGHT, false);
  renderer.setClearColor(0, 0);
  scene = new Scene();
  camera = new PerspectiveCamera(40, WIDTH / HEIGHT, 1, 200);
  camera.position.z = 54;
  camera.add(new PointLight(0xffffff, 0.6));
  scene.add(camera, new AmbientLight(0xffffff, 3));
  renderer.domElement.addEventListener('webglcontextrestored', () => {
    items.forEach((i) => { i.dirty = true; });
    wake();
  });
}

const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const item = e.target._card3d;
    if (!item) continue;
    item.visible = e.isIntersecting;
    item.dirty = true;
  }
  wake();
});

function wake() {
  if (raf === null) raf = requestAnimationFrame(tick);
}

// Cape cards are a flat cape by default; only the hovered one shows the player
// (and keeps it briefly after the pointer leaves).
function showsPlayer(item, now) {
  return !item.hasCape || item.hovered || item.dragging || !!item.yaw || !!item.pitch || now < item.holdUntil;
}

function drawFlatCape(item, alpha) {
  const s = item.capeCanvas.width / 64; // HD capes are larger
  item.ctx.globalAlpha = alpha;
  item.ctx.imageSmoothingEnabled = false;
  item.ctx.drawImage(item.capeCanvas, s, s, 10 * s, 16 * s, 45, 40, 110, 176);
  item.ctx.globalAlpha = 1;
}

// `item.mix` is the cross-fade: 0 = flat cape, 1 = 3D player.
function draw(item) {
  item.ctx.clearRect(0, 0, WIDTH, HEIGHT);
  const t = item.mix * item.mix * (3 - 2 * item.mix); // ease in and out
  if (t < 1) drawFlatCape(item, 1 - t);
  if (t > 0) drawPlayer(item, t);
  item.dirty = false;
}

function drawPlayer(item, alpha) {
  // Cape cards use a closer camera, aimed a little above the middle.
  // Aim low on capes and look down, so the whole cape or elytra is in view.
  const y = item.hasCape ? -4 : 0;
  const left = item.hasCape ? CAM_LEFT : 0;
  const up = item.hasCape ? 0.4 : 0.06;
  const elytra = item.hasCape && item.player.elytra.visible;
  const d = !item.hasCape ? 52 : elytra ? 48 : 39; // wings need more room
  camera.position.set(
    d * Math.cos(up) * Math.sin(left),
    y + d * Math.sin(up),
    d * Math.cos(up) * Math.cos(left)
  );
  camera.lookAt(0, y, 0);
  item.group.rotation.set(item.pitch, item.baseYaw + item.sway + item.yaw, 0);
  scene.add(item.group);
  renderer.render(scene, camera);
  scene.remove(item.group);
  item.ctx.globalAlpha = alpha;
  // The player also grows slightly into place while fading in.
  const scale = item.hasCape ? 0.9 + 0.1 * alpha : 1;
  const w = WIDTH * scale;
  const h = HEIGHT * scale;
  item.ctx.drawImage(renderer.domElement, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h);
  item.ctx.globalAlpha = 1;
}

function tick(now) {
  raf = null;
  if (now - last < FRAME_MS) return wake();
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  // Linux WebKitGTK struggles with constant redraws: there, cards only move
  // while being dragged (and while returning).
  const lowPower = document.documentElement.classList.contains('is-webkit-gtk');
  let again = false;
  const still = document.documentElement.classList.contains('no-ui-animations');

  for (const item of items) {
    if (!item.canvas.isConnected) { dispose(item); continue; }
    if (!item.visible || !item.ready) continue;

    const target = showsPlayer(item, now) ? 1 : 0;
    if (now < item.holdUntil) again = true; // keep ticking until it expires
    if (item.mix === null || still) {
      if (item.mix !== target) item.dirty = true;
      item.mix = target;
    } else if (item.mix !== target) {
      const step = (dt * 1000) / FADE_MS;
      item.mix = target ? Math.min(1, item.mix + step) : Math.max(0, item.mix - step);
      item.dirty = true;
    }
    const fading = item.mix !== target;
    if (fading) again = true;
    if (item.mix === 0) {
      item.time = item.sway = 0;
      if (item.dirty) draw(item);
      continue;
    }

    const returning = !item.dragging && now >= item.returnAt && (item.yaw || item.pitch);
    if (returning) {
      const k = Math.exp(-dt * 7);
      item.yaw *= k;
      item.pitch *= k;
      if (Math.abs(item.yaw) + Math.abs(item.pitch) < 0.01) item.yaw = item.pitch = 0;
      item.dirty = true;
    }
    const idle = !item.dragging && !item.yaw && !item.pitch;
    if (idle && !lowPower && target) {
      item.time += dt;
      // A gentle sway: skins stay facing front, capes keep their back in view.
      item.sway = Math.sin(item.time * 0.9) * (item.hasCape ? 0.5 : 0.22);
      item.dirty = true;
    }
    if (item.dirty) draw(item);
    if ((!lowPower && target) || item.dragging || item.yaw || item.pitch) again = true;
  }
  if (again) wake();
}

function texture(source) {
  const t = new CanvasTexture(source);
  t.magFilter = NearestFilter;
  t.minFilter = NearestFilter;
  return t;
}

function dispose(item) {
  items.delete(item);
  observer.unobserve(item.canvas);
  item.classWatcher?.disconnect();
  item.textures.forEach((t) => t.dispose());
}

function bindDrag(item) {
  const { canvas } = item;
  let pointer = null;
  let moved = false;

  canvas.addEventListener('pointerdown', (e) => {
    moved = false;
    if (e.button !== 0) return;
    // Fold the finished full turns away so the return takes the short way.
    item.yaw = Math.atan2(Math.sin(item.yaw), Math.cos(item.yaw));
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    item.dragging = true;
    canvas.setPointerCapture(e.pointerId);
    wake();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pointer || e.pointerId !== pointer.id) return;
    const dx = e.clientX - pointer.x;
    const dy = e.clientY - pointer.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    moved = true;
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    item.yaw += dx * 0.015;
    item.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, item.pitch + dy * 0.012));
    item.dirty = true;
    wake();
  });
  const release = (e) => {
    if (!pointer || e.pointerId !== pointer.id) return;
    pointer = null;
    item.dragging = false;
    item.yaw = Math.atan2(Math.sin(item.yaw), Math.cos(item.yaw));
    item.returnAt = performance.now() + RETURN_DELAY_MS;
    wake();
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('lostpointercapture', release);
  // A drag must not equip the card; a plain click still does.
  canvas.addEventListener('click', (e) => {
    if (moved) e.stopPropagation();
    moved = false;
  });
}

/// Turns `canvas` into a draggable 3D preview. With `capeUrl` the player is
/// shown from behind wearing it as a cape or elytra.
export async function createSkinCard(canvas, { skinUrl, fallbackSkinUrl, capeUrl, equipment = 'cape', model }) {
  setup();
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  canvas.style.cursor = 'grab';
  canvas.style.touchAction = 'none';

  const skinImage = await loadImage(skinUrl).catch((err) => {
    if (!fallbackSkinUrl) throw err;
    return loadImage(fallbackSkinUrl);
  });
  const capeImage = capeUrl ? await loadImage(capeUrl) : null;
  if (!canvas.isConnected) return; // grid was rebuilt while loading

  const player = new PlayerObject();
  const skinCanvas = document.createElement('canvas');
  loadSkinToCanvas(skinCanvas, skinImage);
  const textures = [texture(skinCanvas)];
  player.skin.map = textures[0];
  player.skin.modelType = model || inferModelType(skinCanvas);

  player.backEquipment = null;
  let capeCanvas = null;
  if (capeImage) {
    capeCanvas = document.createElement('canvas');
    loadCapeToCanvas(capeCanvas, capeImage);
    textures.push(texture(capeCanvas));
    player.cape.map = textures[1];
    player.elytra.map = textures[1];
  }

  const group = new Group();
  group.add(player);
  const item = {
    canvas, ctx: canvas.getContext('2d'), group, player, textures, capeCanvas,
    card: canvas.closest('.dressing-room-skin-card'), hovered: false, holdUntil: 0, mix: null,
    hasCape: !!capeImage,
    baseYaw: capeImage ? Math.PI : -0.4,
    sway: 0, time: 0, yaw: 0, pitch: 0, returnAt: 0,
    dragging: false, visible: false, dirty: true, ready: true,
  };
  if (item.hasCape) player.backEquipment = equipment;
  canvas._card3d = item;
  items.add(item);
  if (item.hasCape && item.card) {
    item.card.addEventListener('pointerenter', () => {
      // Hovering another card ends any pending delay straight away.
      items.forEach((i) => { i.holdUntil = 0; });
      item.hovered = true;
      wake();
    });
    item.card.addEventListener('pointerleave', () => {
      item.hovered = false;
      item.holdUntil = performance.now() + HOLD_MS;
      wake();
    });
  }
  bindDrag(item);
  observer.observe(canvas);
}

/// Draws a still 3D picture of a skin: no animation and no dragging.
export async function renderSkinSnapshot(canvas, { skinUrl, model }) {
  setup();
  const image = await loadImage(skinUrl);
  if (!canvas.isConnected) return;
  const target = document.createElement('canvas');
  const skinCanvas = document.createElement('canvas');
  loadSkinToCanvas(skinCanvas, image);
  const map = texture(skinCanvas);
  const player = new PlayerObject();
  player.skin.map = map;
  player.skin.modelType = model === 'slim' ? 'slim' : model === 'classic' ? 'default' : inferModelType(skinCanvas);
  player.backEquipment = null;
  const group = new Group();
  group.add(player);
  target.width = WIDTH;
  target.height = HEIGHT;
  drawPlayer({ ctx: target.getContext('2d'), group, player, hasCape: false, pitch: 0, baseYaw: -0.4, sway: 0, yaw: 0 }, 1);
  map.dispose();
  // Show it as a plain picture: unlike a canvas, it can't be cleared while its
  // tab is hidden.
  const picture = new Image();
  picture.className = canvas.className;
  picture.alt = '';
  picture.draggable = false;
  picture.src = target.toDataURL();
  canvas.replaceWith(picture);
}

/// Switches every cape preview between 'cape' and 'elytra'.
export function setCardsEquipment(equipment) {
  for (const item of items) {
    if (!item.hasCape) continue;
    item.player.backEquipment = equipment;
    item.dirty = true;
  }
  wake();
}

/// Repaints every card, e.g. after the cards have been rearranged.
export function redrawCards() {
  items.forEach((i) => { i.dirty = true; });
  wake();
}
