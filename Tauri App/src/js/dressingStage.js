// The large 3D "current look" shown beside the Dressing Room.
// It mirrors whatever the main standee is wearing, so every way of changing
// skin or cape is picked up without extra wiring.
import { Render, IdleAnimation, WalkingAnimation, RunningAnimation, WaveAnimation } from 'skin3d';
import { DataTexture, NearestFilter, RGBAFormat } from 'three';

function canvasToDataTexture(canvas) {
  const w = canvas?.width;
  const h = canvas?.height;
  if (!w || !h) return null;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const { data } = ctx.getImageData(0, 0, w, h);
  let hasPixel = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 0) {
      hasPixel = true;
      break;
    }
  }
  if (!hasPixel) return null;
  const tex = new DataTexture(new Uint8Array(data.buffer.slice(0)), w, h, RGBAFormat);
  tex.magFilter = NearestFilter;
  tex.minFilter = NearestFilter;
  tex.flipY = true;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

// Replaces a skin3d viewer's skin CanvasTexture with a DataTexture backed by
// raw RGBA pixels. In WebKitGTK/ANGLE, re-uploading a mutated HTMLCanvasElement
// via texImage2D can intermittently produce a transparent (0,0,0,0) texture,
// which renders as a solid black silhouette on opaque layer 1.
export function replaceViewerSkinTexture(viewer, sourceCanvas = viewer?.skinCanvas, model) {
  if (!viewer?.playerObject?.skin) return false;
  const tex = canvasToDataTexture(sourceCanvas);
  if (!tex) return false;
  const old = viewer.skinTexture;
  viewer.skinTexture = tex;
  viewer.playerObject.skin.map = tex;
  if (model !== undefined) viewer.playerObject.skin.modelType = model;
  viewer.playerObject.skin.visible = true;
  old?.dispose();
  return true;
}

function replaceViewerCapeTexture(viewer, sourceCanvas, equipment) {
  if (!viewer?.playerObject) return false;
  if (!equipment || !sourceCanvas) {
    viewer.resetCape();
    return true;
  }
  const tex = canvasToDataTexture(sourceCanvas);
  if (!tex) return false;
  const old = viewer.capeTexture;
  viewer.capeTexture = tex;
  viewer.playerObject.cape.map = tex;
  viewer.playerObject.elytra.map = tex;
  viewer.playerObject.backEquipment = equipment;
  old?.dispose();
  return true;
}

const ANIMATIONS = { Idle: IdleAnimation, Walk: WalkingAnimation, Run: RunningAnimation, Wave: WaveAnimation };
const RETURN_DELAY_MS = 1000;
const ZOOM_RETURN_DELAY_MS = 3000; // longer, so there is time to look closely
const START = { theta: -0.35, phi: Math.PI / 2 - 0.12, zoom: 0.82, y: 0 };
const MAX_ZOOM = 2.4;
const MIN_ZOOM = 0.6;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function initDressingStage({ getStandee, getName }) {
  const overlay = document.getElementById('dressing-room-overlay');
  const stage = document.getElementById('dressing-stage');
  if (!overlay || !stage || stage.dataset.bound) return;
  stage.dataset.bound = '1';

  const view = stage.querySelector('.dressing-stage-view');
  let viewer = null;
  let animation = 'Idle';
  let signature = '';
  let poll = null;
  let resizer = null;
  let drag = null;
  let timer = null;
  let raf = null;

  // `y` is the height the camera looks at, so zooming can head for the face or feet.
  const look = ({ theta, phi, zoom, y }) => {
    viewer.zoom = zoom; // sets the camera's distance for this zoom level
    const r = viewer.camera.position.length();
    viewer.camera.position.set(
      r * Math.sin(phi) * Math.sin(theta), y + r * Math.cos(phi), r * Math.sin(phi) * Math.cos(theta)
    );
    // skin3d re-aims the camera at this target every frame, so move it too.
    viewer.controls.target.set(0, y, 0);
    viewer.camera.lookAt(0, y, 0);
  };
  // The camera follows a goal on a critically damped spring: it eases in and
  // out, never overshoots, and can change direction mid-turn without a jerk.
  const capes = overlay.querySelector('[data-dressing-section="capes"]');
  const home = () => (capes?.classList.contains('active') ? Math.PI - 0.35 : START.theta);
  const cur = { ...START };
  const goal = { ...cur };
  const speed = { theta: 0, phi: 0, zoom: 0, y: 0 };
  let stiffness = 6;
  let before = 0;

  const step = (now) => {
    raf = null;
    if (!viewer) return;
    const dt = Math.min(0.05, Math.max(0, (now - before) / 1000));
    before = now;
    const decay = Math.exp(-stiffness * dt);
    let moving = false;
    for (const key of Object.keys(speed)) {
      const gap = cur[key] - goal[key];
      const pull = (speed[key] + stiffness * gap) * dt;
      speed[key] = (speed[key] - stiffness * pull) * decay;
      cur[key] = goal[key] + (gap + pull) * decay;
      if (Math.abs(cur[key] - goal[key]) + Math.abs(speed[key]) > 0.001) moving = true;
    }
    look(cur);
    if (moving) raf = requestAnimationFrame(step);
  };
  const glide = (k) => {
    stiffness = k;
    if (raf !== null) return;
    before = performance.now();
    raf = requestAnimationFrame(step);
  };
  const stopReturn = () => clearTimeout(timer);
  const returnHome = () => {
    const turn = home() - cur.theta;
    goal.theta = cur.theta + Math.atan2(Math.sin(turn), Math.cos(turn)); // short way
    Object.assign(goal, { phi: START.phi, zoom: START.zoom, y: START.y });
    glide(5.5);
  };
  const scheduleReturn = () => {
    stopReturn();
    const zoomed = Math.abs(goal.zoom - START.zoom) > 0.01;
    timer = setTimeout(returnHome, zoomed ? ZOOM_RETURN_DELAY_MS : RETURN_DELAY_MS);
  };

  if (capes) {
    let onCapes = capes.classList.contains('active');
    new MutationObserver(() => {
      if (capes.classList.contains('active') === onCapes) return;
      onCapes = !onCapes;
      if (!viewer || drag) return; // a drag returns to the new side on release
      stopReturn();
      returnHome();
    }).observe(capes, { attributes: true, attributeFilter: ['class'] });
  }

  const sync = () => {
    const source = getStandee();
    if (!viewer || !source?.playerObject?.skin.map) return;
    const player = source.playerObject;
    const model = player.skin.modelType === 'slim' ? 'slim' : 'default';
    const hasCape = !!player.cape.map;
    const equipment = hasCape ? player.backEquipment : null;
    const name = getName() || 'Player';
    // skin3d makes a new texture on every load, so its id shows a change.
    // (Encoding the canvases to compare them made the animation stutter.)
    const next = [
      player.skin.map.uuid, model, equipment,
      equipment ? player.cape.map.uuid : '', name,
    ].join('|');
    if (next === signature) return;
    if (!replaceViewerSkinTexture(viewer, source.skinCanvas, model)) return;
    signature = next;
    replaceViewerCapeTexture(viewer, source.capeCanvas, equipment);

    stage.querySelector('.dressing-stage-name').textContent = name;
    stage.querySelector('[data-chip="model"]').textContent = model === 'slim' ? 'Slim arms' : 'Normal arms';
    stage.querySelector('[data-chip="back"]').textContent =
      equipment === 'elytra' ? 'Elytra' : equipment === 'cape' ? 'Cape' : 'No cape';
    stage.classList.add('ready');
  };

  const animate = () => {
    if (viewer) viewer.animation = new ANIMATIONS[animation]();
    stage.querySelectorAll('[data-anim]').forEach((b) => b.classList.toggle('active', b.dataset.anim === animation));
  };

  // The canvas covers the whole room, so a zoomed player is never cut off: it
  // carries on behind the skins and capes. The view offset keeps the player
  // sized and centred on the view, as if the canvas were still that small.
  const fit = () => {
    if (!viewer || !view.clientWidth || !view.clientHeight) return;
    const left = stage.offsetLeft + view.offsetLeft;
    const top = stage.offsetTop + view.offsetTop;
    const width = overlay.clientWidth;
    const height = overlay.clientHeight;
    viewer.setSize(width, height);
    Object.assign(viewer.canvas.style, { left: `${-left}px`, top: `${-top}px` });
    viewer.camera.setViewOffset(view.clientWidth, view.clientHeight, -left, -top, width, height);
  };

  const start = () => {
    if (viewer) return;
    // A fresh canvas each time: a disposed WebGL canvas can't be reused.
    const canvas = document.createElement('canvas');
    view.replaceChildren(canvas);
    viewer = new Render({
      canvas,
      width: view.clientWidth || 500,
      height: view.clientHeight || 700,
      fov: 40,
      zoom: START.zoom,
      enableControls: false,
      enableRotation: false,
      allowZoom: false,
      // Linux WebKitGTK: draw fewer pixels. Keep FXAA on: without that pass
      // the colours are converted twice and the skin looks whitish.
      ...(document.documentElement.classList.contains('is-webkit-gtk') ? { maxPixelRatio: 1 } : {}),
    });
    viewer.controls.enabled = false;
    Object.assign(cur, START, { theta: home() });
    Object.assign(goal, cur);
    for (const key of Object.keys(speed)) speed[key] = 0;
    look(cur);
    animate();
    resizer = new ResizeObserver(fit);
    resizer.observe(view);
    resizer.observe(stage);
    resizer.observe(overlay);
    fit();
    signature = '';
    sync();
    poll = setInterval(sync, 300);
  };

  const stop = () => {
    if (!viewer) return;
    clearInterval(poll);
    stopReturn();
    cancelAnimationFrame(raf);
    raf = null;
    resizer.disconnect();
    viewer.dispose();
    viewer.renderer.forceContextLoss();
    viewer = null;
    drag = null;
    view.replaceChildren();
    stage.classList.remove('ready');
  };

  view.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !viewer) return;
    stopReturn();
    Object.assign(goal, cur); // grab the player where it is now
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    view.setPointerCapture(e.pointerId);
  });
  view.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    goal.theta -= (e.clientX - drag.x) * 0.01;
    goal.phi = Math.min(Math.PI - 0.35, Math.max(0.35, goal.phi - (e.clientY - drag.y) * 0.01));
    glide(18);
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  const release = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    scheduleReturn();
  };
  view.addEventListener('pointerup', release);
  view.addEventListener('pointercancel', release);

  // Scroll or trackpad pinch to zoom, towards the height under the pointer.
  view.addEventListener('wheel', (e) => {
    if (!viewer) return;
    e.preventDefault();
    stopReturn();
    const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    const factor = Math.exp(-clamp(pixels, -120, 120) * (e.ctrlKey ? 0.01 : 0.0018));
    const zoom = clamp(goal.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    const box = view.getBoundingClientRect();
    const pointed = clamp((0.5 - (e.clientY - box.top) / box.height) * 36, -14, 14);
    if (zoom > goal.zoom) {
      goal.y += (pointed - goal.y) * (1 - goal.zoom / zoom);
    } else if (goal.zoom > START.zoom) {
      // Zooming out drifts back to the middle.
      goal.y *= clamp((zoom - START.zoom) / (goal.zoom - START.zoom), 0, 1);
    }
    goal.zoom = zoom;
    glide(12);
    if (!drag) scheduleReturn();
  }, { passive: false });
  view.addEventListener('dblclick', () => {
    if (!viewer) return;
    stopReturn();
    returnHome();
  });

  stage.querySelectorAll('[data-anim]').forEach((button) => {
    button.addEventListener('click', () => {
      animation = button.dataset.anim;
      animate();
    });
  });

  new MutationObserver(() => {
    if (overlay.classList.contains('hidden')) stop();
    else if (overlay.classList.contains('dr-open')) start();
  }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
}
