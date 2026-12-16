'use strict';

const image = document.getElementById('pin-image');
const imageNav = document.getElementById('pin-images');
const previousImage = document.getElementById('pin-image-previous');
const nextImage = document.getElementById('pin-image-next');
const viewport = document.getElementById('pin-viewport');
const wheelZoom = document.getElementById('pin-wheel-zoom');
const selection = document.getElementById('pin-selection');
const title = document.getElementById('pin-title');
const titleText = document.getElementById('pin-title-text');
const titleInput = document.getElementById('pin-title-input');
const titleError = document.getElementById('pin-title-error');
const zoom = document.getElementById('zoom');
const zoomIn = document.getElementById('zoom-in');
const zoomOut = document.getElementById('zoom-out');
const toolbar = document.getElementById('toolbar');
const surface = document.getElementById('pin-surface');
const errorElement = document.getElementById('pin-error');
const api = window.pinTask;
let state;
let stateRequest = 0;
let latestImageRevision = -1;
let requestedImageRevision = -1;
let shownImageRevision = -1;
let navigating = false;
let pointerInside;
let press = null;
let cropPending = false;
let settling = Promise.resolve();
let cleanClicks = 0;
let clickAllowed = null;
let clickTarget = null;
let clickEpoch = 0;
let wheelDelta = 0;
let wheelTime = -Infinity;
let wheelSequence = 0;
let wheelFeedbackFloor = 0;
let wheelFeedbackTimer;
let rename = null;
let closing = false;
let disposed = false;
let beginError = false;

function showError(error) {
  console.error('PinTask pin operation failed', error);
  beginError = false;
  errorElement.textContent = '贴图操作失败，请关闭后从主窗口重新打开。';
  errorElement.hidden = false;
}

function observeImageRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision <= latestImageRevision) return;
  latestImageRevision = revision;
  viewport.hidden = true;
  finish(false);
  resetClicks();
  resetWheel();
  discardWheelFeedback();
}

async function loadImage(revision) {
  if (requestedImageRevision === revision) return;
  requestedImageRevision = revision;
  const isCurrent = () => !disposed && revision === latestImageRevision;
  try {
    const dataUrl = await (revision > 0 ? api.readPinImage(revision) : api.readPinImage());
    if (!isCurrent()) return;
    if (dataUrl === null) { requestedImageRevision = -1; void refresh(); return; }
    image.src = dataUrl;
    await image.decode();
    if (!isCurrent()) return;
    shownImageRevision = revision;
    layoutViewport();
  } catch (error) {
    if (isCurrent()) showError(error);
  }
}

async function refresh(notifiedImageRevision) {
  if (disposed) return;
  observeImageRevision(notifiedImageRevision);
  const request = ++stateRequest;
  try {
    const next = await api.readPinState();
    if (disposed || request !== stateRequest) return;
    const imageRevision = next.imageRevision ?? 0;
    if (imageRevision < latestImageRevision) return;
    observeImageRevision(imageRevision);
    const previous = state;
    state = next;
    const oldMouse = previous?.preferences.mouse;
    const mouse = next.preferences.mouse;
    const presentationChanged = previous?.mode !== next.mode || previous?.collapsed !== next.collapsed;
    if (presentationChanged) resetClicks();
    if (!oldMouse || oldMouse.wheelZoom !== mouse.wheelZoom || oldMouse.wheelStepPercent !== mouse.wheelStepPercent ||
        presentationChanged) {
      resetWheel();
      discardWheelFeedback();
    }
    // Native resize updates the crop while dragging; only renderer-owned pan/select previews depend on its old geometry.
    if (presentationChanged || (press?.box && ['x', 'y', 'width', 'height'].some(key => previous.crop[key] !== next.crop[key]))) {
      finish(false);
    }
    if (next.collapsed && !previous?.collapsed) discardTitleEdit();

    const expanded = !next.collapsed;
    const thumbnail = next.mode === 'thumbnail';
    const effectInset = expanded ? next.effectInset : 0;
    document.body.toggleAttribute('data-collapsed', next.collapsed);
    document.body.toggleAttribute('data-active', expanded && next.active);
    document.body.toggleAttribute('data-thumbnail', expanded && thumbnail);
    document.body.toggleAttribute('data-image-resize', expanded && !thumbnail && next.imageResize);
    document.body.toggleAttribute('data-shadow', expanded && next.preferences.pin.shadow);
    document.body.style.setProperty('--pin-effect-inset', `${effectInset}px`);
    document.body.style.setProperty('--pin-image-left', `${next.imageShell?.left ?? 0}px`);
    document.body.style.setProperty('--pin-image-right', `${next.imageShell?.right ?? 0}px`);
    document.body.style.setProperty('--pin-border-width', `${next.preferences.pin.borderWidth}px`);
    document.body.dataset.edge = next.edge ?? '';
    renderTitle();
    toolbar.hidden = next.collapsed || next.preferences.pin.toolbar !== 'compact';
    surface.hidden = next.collapsed;
    zoomIn.hidden = zoomOut.hidden = thumbnail;
    zoom.textContent = `${Math.round(state.zoom * 100)}%`;
    layoutViewport();
    void loadImage(imageRevision);
    if (next.edge && (next.edge !== previous?.edge) && pointerInside !== undefined) reportPresence();
  } catch (error) {
    if (!disposed && request === stateRequest) showError(error);
  }
}

for (const [button, action] of [[previousImage, 'previous-image'], [nextImage, 'next-image']]) {
  button.addEventListener('click', async () => {
    if (disposed || closing || document.hidden || rename || press || cropPending || navigating ||
        viewport.hidden || imageNav.hidden || button.disabled) return;
    navigating = true;
    resetClicks();
    try {
      await settling;
      if (!disposed && !closing && !document.hidden && !rename && !press && !viewport.hidden &&
          !imageNav.hidden && !button.disabled) {
        await api.controlPin(action);
        await refresh();
      }
    } catch (error) {
      if (!disposed) showError(error);
    } finally { navigating = false; }
  });
}

for (const [button, action] of [[zoomIn, 'zoom-in'], [zoomOut, 'zoom-out']]) {
  button.addEventListener('click', () => {
    if (!rename && state?.mode === 'full' && !state.collapsed) void api.controlPin(action).catch(showError);
  });
}
document.getElementById('pin-menu').addEventListener('click', () => {
  if (!rename) void api.controlPin('menu').catch(showError);
});
document.getElementById('close').addEventListener('click', () => { void closePin('close'); });

function resetClicks() { cleanClicks = 0; clickAllowed = clickTarget = null; clickEpoch++; }
function resetWheel() { wheelDelta = 0; wheelTime = -Infinity; }
function hideWheelFeedback() {
  clearTimeout(wheelFeedbackTimer);
  wheelFeedbackTimer = undefined;
  wheelZoom.hidden = true;
}

function discardWheelFeedback() {
  wheelFeedbackFloor = wheelSequence;
  hideWheelFeedback();
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

async function closePin(action) {
  if (disposed || closing || document.hidden || (action === 'double-click-close' && rename)) return;
  closing = true;
  resetWheel();
  discardWheelFeedback();
  discardTitleEdit();
  try { await api.controlPin(action); }
  catch (error) { if (!disposed) showError(error); }
  finally { closing = false; }
}

function renderTitle() {
  const label = state?.title ?? '';
  const caption = state?.caption;
  const editing = !!rename?.ready && !state?.collapsed;
  titleText.textContent = caption?.text ?? label;
  titleText.setAttribute('aria-label', label);
  title.toggleAttribute('data-untitled', !label);
  title.style.marginLeft = caption && caption.width ? `${caption.left - (state.collapsed ? 0 : state.effectInset)}px` : '';
  title.style.width = caption && caption.width ? `${caption.width}px` : '';
  titleText.hidden = editing || !label;
  titleInput.hidden = !editing;
  title.hidden = !editing && !label && !state?.collapsed;
  if (caption && !titleText.hidden) {
    // Keep every selected grapheme even if an unusually wide label won't fit on the monitor.
    // A transform does not affect the fitted image, input, or intrinsic text measurement.
    titleText.style.transform = '';
    const width = titleText.getBoundingClientRect().width;
    if (width > caption.width - 12) titleText.style.transform = `scaleX(${Math.max(1, caption.width - 12) / width})`;
  }
  const count = state?.imageCount ?? 0, index = state?.imageIndex ?? 0;
  imageNav.hidden = !!rename || state?.mode !== 'full' || state.collapsed || count < 2;
  const focused = document.activeElement;
  if (imageNav.hidden && (focused === previousImage || focused === nextImage)) {
    if (state?.collapsed) focused.blur();
    else surface.focus({ preventScroll: true });
  }
  previousImage.disabled = index === 0;
  nextImage.disabled = index + 1 >= count;
}

function setTitleError(message = '') {
  titleError.textContent = message;
  titleError.hidden = !message;
  if (message) titleInput.setAttribute('aria-invalid', 'true');
  else titleInput.removeAttribute('aria-invalid');
}

function clearBeginError() {
  if (!beginError) return;
  beginError = false;
  errorElement.hidden = true;
  errorElement.textContent = '';
}

function clearTitleEdit(restoreFocus = false) {
  const hadFocus = document.activeElement === titleInput;
  rename = null;
  titleInput.value = '';
  titleInput.readOnly = false;
  setTitleError();
  renderTitle();
  layoutViewport();
  if (restoreFocus && hadFocus && !surface.hidden && !document.hidden) surface.focus({ preventScroll: true });
}

function discardTitleEdit() {
  clearBeginError();
  if (!rename) return;
  const { pending } = rename;
  clearTitleEdit();
  // Native also invalidates this session on hide/close; don't surface expected stale IPC errors.
  if (!disposed && pending !== 'cancel') void api.editPinTitle({ kind: 'cancel' }).catch(() => {});
}

async function beginTitleEdit() {
  if (rename || closing || disposed || document.hidden) return;
  clearBeginError();
  finish(false);
  resetClicks();
  resetWheel();
  const edit = { ready: false, pending: 'begin', composing: false };
  rename = edit;
  renderTitle();
  try {
    const result = await api.editPinTitle({ kind: 'begin' });
    if (rename !== edit) return;
    if (result.kind !== 'editing') {
      clearTitleEdit();
      if (result.kind === 'failed') {
        beginError = true;
        errorElement.textContent = result.message;
        errorElement.hidden = false;
      }
      return;
    }
    // The renderer may still be catching up with the visible window state.
    if (!state || state.collapsed) await refresh();
    if (rename !== edit) return;
    if (!state || state.collapsed || document.hidden) { discardTitleEdit(); return; }
    edit.ready = true;
    edit.pending = null;
    titleInput.value = result.title;
    renderTitle();
    layoutViewport();
    titleInput.focus({ preventScroll: true });
    titleInput.select();
  } catch (error) {
    if (rename !== edit) return;
    discardTitleEdit();
    showError(error);
  }
}

async function finishTitleEdit(kind) {
  const edit = rename;
  edit.pending = kind;
  titleInput.readOnly = true;
  setTitleError();
  let result;
  try {
    result = await api.editPinTitle(kind === 'save' ? { kind, title: titleInput.value } : { kind });
  } catch {
    result = { kind: 'failed', message: '无法更新行动标题，请重试。' };
  }
  if (rename !== edit) return;
  if (result.kind === 'cancelled' || result.kind === 'saved') {
    clearTitleEdit(true);
    if (result.kind === 'saved') void refresh();
  } else {
    edit.pending = null;
    titleInput.readOnly = false;
    setTitleError(result.kind === 'failed' ? result.message : '无法更新行动标题，请重试。');
  }
}

titleInput.addEventListener('compositionstart', () => { if (rename?.ready) rename.composing = true; });
titleInput.addEventListener('compositionend', () => { if (rename?.ready) rename.composing = false; });
titleInput.addEventListener('input', () => { if (!rename?.pending) setTitleError(); });

function setImageCrop(crop, x = crop.x, y = crop.y) {
  image.style.width = `${100 / crop.width}%`;
  image.style.height = `${100 / crop.height}%`;
  image.style.left = `${-100 * x / crop.width}%`;
  image.style.top = `${-100 * y / crop.height}%`;
}

function sameBox(a, b) {
  return ['left', 'top', 'width', 'height'].every(key => a[key] === b[key]);
}

function layoutViewport() {
  const { width, height } = surface.getBoundingClientRect();
  if (!state || state.collapsed || shownImageRevision !== latestImageRevision ||
      !image.naturalWidth || !image.naturalHeight || !width || !height) {
    viewport.hidden = true;
    title.style.transform = '';
    if (press?.box) finish(false);
    return;
  }
  const { crop } = state;
  const cropWidth = image.naturalWidth * crop.width;
  const cropHeight = image.naturalHeight * crop.height;
  // Keep the clipped pixels and gesture coordinates on the same fitted rectangle, not the window's padding.
  // Native rounds the thumbnail shell outward; use its scale rather than stretching into that fractional gap.
  const scale = Math.min(width / cropWidth, height / cropHeight, state.mode === 'thumbnail' ? state.zoom : Infinity);
  const fittedWidth = cropWidth * scale;
  const fittedHeight = cropHeight * scale;
  const verticalInset = Math.max(0, (height - fittedHeight) / 2);
  Object.assign(viewport.style, { left: `${(width - fittedWidth) / 2}px`, top: `${verticalInset}px`,
    width: `${fittedWidth}px`, height: `${fittedHeight}px` });
  // Reserve the same native row, but close the gap to the image when the viewport is letterboxed.
  title.style.transform = verticalInset ? `translateY(${-verticalInset}px)` : '';
  viewport.hidden = false;
  if (press?.box && !sameBox(press.box, viewport.getBoundingClientRect())) finish(false);
  if (press?.kind !== 'pan' || !press.moved) setImageCrop(crop);
}

function cropEdit(gesture, event) {
  const { box, x, y } = gesture;
  if (gesture.kind === 'pan') {
    return { kind: 'pan', dx: clamp((event.clientX - x) / box.width, -1, 1),
      dy: clamp((event.clientY - y) / box.height, -1, 1) };
  }
  const x1 = clamp((x - box.left) / box.width, 0, 1);
  const y1 = clamp((y - box.top) / box.height, 0, 1);
  const x2 = clamp((event.clientX - box.left) / box.width, 0, 1);
  const y2 = clamp((event.clientY - box.top) / box.height, 0, 1);
  return { kind: 'select', x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

function previewCrop(edit) {
  if (edit.kind === 'pan') {
    const { crop } = state;
    setImageCrop(crop, clamp(crop.x - edit.dx * crop.width, 0, 1 - crop.width),
      clamp(crop.y - edit.dy * crop.height, 0, 1 - crop.height));
  } else {
    Object.assign(selection.style, { left: `${edit.x * 100}%`, top: `${edit.y * 100}%`,
      width: `${edit.width * 100}%`, height: `${edit.height * 100}%` });
    selection.hidden = !edit.width || !edit.height;
  }
}

function requestMove(gesture) {
  if (press !== gesture || gesture.raf || gesture.inFlight || !gesture.dirty) return;
  gesture.raf = requestAnimationFrame(() => {
    gesture.raf = 0;
    gesture.dirty = false;
    gesture.inFlight = gesture.token.then(token => {
      if (press !== gesture || !token) return false;
      if (!gesture.resizeCursor) gesture.target.classList.add('dragging');
      return api.updatePinDrag(token);
    }).catch(showError).finally(() => {
      gesture.inFlight = null;
      requestMove(gesture);
    });
  });
}

async function commitCrop(edit) {
  cropPending = true;
  try {
    await api.editPinCrop(edit);
    await refresh();
  } catch (error) {
    showError(error);
  } finally {
    cropPending = false;
    layoutViewport();
  }
}

function finish(commit, edit) {
  const gesture = press;
  press = null;
  if (!gesture) return;
  const { target, captureTarget } = gesture;
  target.classList.remove('dragging');
  if (gesture.resizeCursor) target.removeAttribute('data-pin-resize');
  surface.classList.remove('panning', 'selecting');
  selection.hidden = true;
  const editCrop = commit && gesture.moved && edit &&
    (edit.kind === 'pan' ? edit.dx || edit.dy : edit.width && edit.height);
  if (gesture.box && gesture.kind === 'pan') {
    if (editCrop) previewCrop(edit);
    else setImageCrop(state.crop);
  }
  if (gesture.raf) cancelAnimationFrame(gesture.raf);
  if (captureTarget.hasPointerCapture(gesture.id)) captureTarget.releasePointerCapture(gesture.id);
  clickAllowed = commit && gesture.kind === 'move' && !gesture.moved && !gesture.resizeCursor &&
    (target === surface || captureTarget === titleText) ? captureTarget : null;
  if (!clickAllowed) resetClicks();
  if (gesture.token) {
    const ended = gesture.token.then(async token => {
      await gesture.inFlight;
      if (token) await api.endPinDrag(token, commit && gesture.moved);
    }).catch(showError);
    settling = Promise.all([settling, ended]).then(() => {});
  } else if (commit && gesture.button === 2 && !gesture.moved) {
    openMenu();
  } else if (editCrop) void commitCrop(edit);
}

function pointerDown(event, target) {
  if (rename || closing || event.target === titleInput) return;
  if (!event.isPrimary || event.pointerType !== 'mouse' ||
      (event.button !== 0 && event.button !== 2)) { resetClicks(); return; }
  if (press) return;
  const right = event.button === 2;
  if (!right && (event.target === previousImage || event.target === nextImage)) { resetClicks(); return; }
  if (!right && (target === toolbar || state?.collapsed)) return;
  clickAllowed = null;
  resetWheel();
  const inThumbnail = target === surface && state?.mode === 'thumbnail' && !state.collapsed;
  let box;
  if (inThumbnail && !cropPending && (right || event.shiftKey)) {
    layoutViewport();
    const rect = viewport.getBoundingClientRect();
    if (!viewport.hidden && rect.width && rect.height &&
        event.clientX >= rect.left && event.clientX <= rect.right &&
        event.clientY >= rect.top && event.clientY <= rect.bottom) box = rect;
  }
  const kind = right ? (box ? 'select' : 'menu') : (event.shiftKey ? 'pan' : 'move');
  const imageResize = target === surface && state?.mode === 'full' && state.imageResize;
  const resizeCursor = (inThumbnail || imageResize) && kind === 'move' ? event.target?.dataset?.pinResize : null;
  // The target only controls the cursor and click handling. Native chooses the trusted grip.
  const token = kind === 'move' && (state?.preferences.mouse.drag || inThumbnail || imageResize)
    ? api.beginPinDrag().catch(error => { showError(error); return null; }) : null;
  // Capture on the text itself so Chromium still targets it for click and dblclick.
  const captureTarget = !right && target === title && event.target === titleText ? titleText : target;
  press = { target, captureTarget, kind, box, button: event.button, id: event.pointerId, x: event.clientX, y: event.clientY,
    moved: false, token, resizeCursor, raf: 0, inFlight: null, dirty: false };
  if (resizeCursor) target.setAttribute('data-pin-resize', resizeCursor);
  captureTarget.setPointerCapture(event.pointerId);
}

function pointerMove(event) {
  const gesture = press;
  if (!gesture || event.pointerId !== gesture.id) return;
  if (event.buttons !== (gesture.button === 0 ? 1 : 2)) { finish(false); return; }
  // This is only an intent threshold. Window movement never uses renderer coordinates.
  if (!gesture.moved && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 4) return;
  gesture.moved = true;
  resetClicks();
  if (gesture.box) {
    previewCrop(cropEdit(gesture, event));
    surface.classList.add(gesture.kind === 'pan' ? 'panning' : 'selecting');
  } else if (gesture.token) {
    gesture.dirty = true;
    requestMove(gesture);
  }
}

function pointerUp(event) {
  const gesture = press;
  if (!gesture || event.pointerId !== gesture.id) return;
  if (event.button !== gesture.button || event.buttons !== 0) { finish(false); return; }
  if (gesture.box) {
    layoutViewport();
    if (press !== gesture) return;
  }
  if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 4) gesture.moved = true;
  finish(true, gesture.box && cropEdit(gesture, event));
}

for (const target of [surface, title, toolbar]) {
  target.addEventListener('pointerdown', event => pointerDown(event, target));
  target.addEventListener('pointermove', pointerMove);
  target.addEventListener('pointerup', pointerUp);
  for (const name of ['pointercancel', 'lostpointercapture']) {
    target.addEventListener(name, event => { if (event.pointerId === press?.id && press.target === target) finish(false); });
  }
}
window.addEventListener('blur', () => { discardTitleEdit(); finish(false); resetClicks(); resetWheel(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    discardTitleEdit();
    finish(false);
    resetClicks();
    resetWheel();
    discardWheelFeedback();
    pointerInside = undefined;
  } else void refresh();
});
window.addEventListener('pagehide', () => {
  disposed = true;
  discardWheelFeedback();
  discardTitleEdit();
});
for (const target of [surface, title]) {
  const candidate = target === title ? titleText : surface;
  target.addEventListener('click', event => {
    if (clickAllowed !== candidate || (target === title && event.target !== titleText)) { resetClicks(); return; }
    cleanClicks = event.detail === 1 || clickTarget !== candidate ? 1 : cleanClicks + 1;
    clickTarget = candidate;
    clickAllowed = null;
  });
  target.addEventListener('dblclick', event => {
    const eligible = !rename && !state?.collapsed && clickTarget === candidate && cleanClicks >= 2 && event.button === 0;
    const action = target === title
      ? eligible && event.target === titleText && !titleText.hidden && beginTitleEdit
      : eligible && state?.preferences.mouse.doubleClickClose && (() => closePin('double-click-close'));
    resetClicks();
    const epoch = clickEpoch;
    if (action) {
      event.preventDefault();
      // The title path shares the F2 editor; native verifies the sender owns current focus.
      void settling.then(() => { if (epoch === clickEpoch && !press) return action(); });
    }
  });
}
function openMenu() {
  resetClicks();
  resetWheel();
  void settling.then(() => {
    if (!rename && !closing && !disposed && !document.hidden) return api.controlPin('menu');
  }).catch(showError);
}

document.addEventListener('contextmenu', event => event.preventDefault(), { capture: true });
document.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return;
  if (rename) {
    if (!rename.composing && !event.shiftKey && (event.key === 'Enter' || event.key === 'Escape')) {
      event.preventDefault();
      if (event.key === 'Escape' && rename.pending === 'begin' && !event.repeat) {
        discardTitleEdit();
      } else if (rename.ready && !rename.pending && !event.repeat) {
        void finishTitleEdit(event.key === 'Enter' ? 'save' : 'cancel');
      }
    }
    return;
  }
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
  event.preventDefault();
  if (!event.repeat && !press) openMenu();
});

function reportPresence() {
  if (state?.edge && !document.hidden) {
    void api.controlPin(pointerInside ? 'edge-enter' : 'edge-leave').catch(showError);
  }
}

for (const [name, inside] of [['pointerenter', true], ['pointerleave', false]]) {
  document.documentElement.addEventListener(name, event => {
    if (event.pointerType !== 'mouse' || pointerInside === inside) return;
    pointerInside = inside;
    reportPresence();
  });
}

async function zoomByWheel(steps) {
  const sequence = ++wheelSequence;
  try {
    const actual = await api.zoomPinWheel(steps);
    // Rejections don't replace the latest accepted step or extend its deadline.
    if (sequence <= wheelFeedbackFloor || document.hidden || !Number.isFinite(actual)) return;
    wheelFeedbackFloor = sequence;
    clearTimeout(wheelFeedbackTimer);
    wheelZoom.textContent = `${Math.round(actual * 100)}%`;
    wheelZoom.hidden = false;
    wheelFeedbackTimer = setTimeout(hideWheelFeedback, 2000);
  } catch (error) {
    if (sequence > wheelFeedbackFloor && !document.hidden) showError(error);
  }
}

surface.addEventListener('wheel', event => {
  resetClicks();
  if (event.ctrlKey || event.metaKey) { event.preventDefault(); return; }
  if (disposed || document.hidden || rename || closing || press || state?.collapsed || state?.mode !== 'full' ||
      !state.preferences.mouse.wheelZoom ||
      !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
  event.preventDefault();
  const now = performance.now();
  if (now - wheelTime > 350) wheelDelta = 0;
  wheelTime = now;
  const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 100 : 1;
  wheelDelta += Math.max(-400, Math.min(400, event.deltaY * unit));
  const steps = Math.trunc(wheelDelta / 100);
  wheelDelta -= steps * 100;
  if (steps) void zoomByWheel(-steps);
}, { passive: false });

new ResizeObserver(layoutViewport).observe(surface);
api.onPinStateChanged(refresh);
api.onPinTitleEditRequested(beginTitleEdit);
void refresh();
