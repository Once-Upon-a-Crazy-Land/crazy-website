'use strict';
let book;
const byId = id => document.getElementById(id);
const pagePicker = byId('page-picker');
const previousSpread = byId('spread-previous');
const nextSpread = byId('spread-next');
const bookmarkPicker = byId('bookmark-picker');
const bookmarkPreview = byId('bookmark-preview');
const bookmarkCanvas = byId('bookmark-ink');
const spreadElement = document.querySelector('.editor-spread');
const views = ['left', 'right'].map(position => {
  const stage = spreadElement.querySelector('.page-' + position);
  return {
    position,
    stage,
    paper: stage.querySelector('.page-art'),
    artwork: stage.querySelector('.page-artwork'),
    layerNodes: new Map(),
    marks: stage.querySelector('.marks'),
    arrows: stage.querySelector('.spread-arrows'),
    outline: stage.querySelector('.lasso-outline')
  };
});
const ignoreTouch = byId('ignore-touch');
const enlargePage = byId('enlarge-page');
const bookmarkLasso = byId('bookmark-lasso');
const pendingDraws = new Set();
const pendingArtwork = new Set();
const layerPicker = byId('layer-picker');
const selectedLayers = new WeakMap();
const layerHistory = new WeakMap();
let zoomStart;
const status = byId('save-status');
const layout = document.querySelector('.layout');
const retrySave = document.createElement('button');
retrySave.type = 'button';
retrySave.textContent = 'Retry';
retrySave.hidden = true;
byId('open-book').after(retrySave);
layout.inert = true;
status.textContent = 'Loading the shared book…';
const requested = new URLSearchParams(location.search);
const editableSheets = () => [book.endpapers.first, ...book.sheets, book.endpapers.last];
const redoStrokes = new WeakMap();
let sheetId;
let side = requested.get('side') === 'back' ? 'back' : 'front';
let bookmarkId = '';
let tool = 'select';
let gesture = null;
let bookmarkStroke = null;
let drawingSurface = 'page';
let lastPenInput = -Infinity;
let lassoSelection = null;
let lassoGesture = null;
let openedSpread;
let activeView;

const sheet = () => editableSheets().find(item => item.id === sheetId);
const page = () => sheet()[side];
const bookmark = () => page().bookmarks.find(item => item.id === bookmarkId);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

let sharedRevision = null;
let queuedSave;
let saveAttempt;
let saveTimer;
let saving = false;
let saveConflict = false;

function rememberDraft() {
  try {
    if (!queuedSave) {
      localStorage.removeItem(BookData.draftKey);
      return;
    }
    localStorage.setItem(BookData.draftKey, JSON.stringify({
      revision: sharedRevision,
      attemptId: saveAttempt?.updateId,
      book: JSON.parse(queuedSave.snapshot)
    }));
  } catch {
    // The pending version remains available in this tab.
  }
}

function readDraft() {
  try {
    return JSON.parse(localStorage.getItem(BookData.draftKey));
  } catch {
    return null;
  }
}

function save(message = 'Saved for all visitors.') {
  queuedSave = { snapshot: JSON.stringify(book), message };
  rememberDraft();
  if (!saveConflict) {
    status.textContent = 'Saving changes…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(publishChanges, 300);
  }
}

async function publishChanges() {
  if (!queuedSave || saving || saveConflict) return;
  saving = true;
  retrySave.hidden = true;
  saveAttempt ??= { revision: sharedRevision, updateId: crypto.randomUUID(), pending: queuedSave };
  const { revision, updateId, pending } = saveAttempt;
  rememberDraft();

  try {
    const body = '{"revision":' + JSON.stringify(revision) +
      ',"updateId":' + JSON.stringify(updateId) + ',"book":' + pending.snapshot + '}';
    const result = await BookData.saveBook(body);
    sharedRevision = result.revision;
    saveAttempt = undefined;
    if (queuedSave === pending) {
      queuedSave = undefined;
      status.textContent = pending.message;
    }
    rememberDraft();
    try {
      localStorage.setItem(BookData.publishedKey, sharedRevision);
    } catch {
      // Visitors still load from the server on each visit.
    }
  } catch (error) {
    if (error.status === 409) {
      saveConflict = true;
      status.textContent = 'A newer book was saved in another editor. Your unsaved copy is kept in this browser.';
    } else {
      if (error.status === 400 || error.status === 413) saveAttempt = undefined;
      status.textContent = error.status === 401 || error.status === 403
        ? 'Sign in again in another tab, then retry saving here.'
        : 'Changes are waiting to be saved. Retry when you’re ready.';
      retrySave.hidden = false;
    }
  } finally {
    saving = false;
    if (queuedSave && !saveConflict && retrySave.hidden) publishChanges();
  }
}

function fillPicker(picker, records, current, label) {
  picker.replaceChildren(...records.map((record, index) => {
    const option = document.createElement('option');
    option.value = record.id;
    option.textContent = label(record, index);
    return option;
  }));
  picker.value = current;
}

function faceName({ sheet, side }) {
  if (sheet.endpaper) return sheet.title.trim() || (sheet.endpaper === 'first' ? 'First page' : 'Last page');
  const title = sheet.title.trim() || 'Sheet ' + (book.sheets.indexOf(sheet) + 1);
  return title + ' (' + side + ')';
}

function renderPageList() {
  const { allFaces: faces, rightIndex } = openedSpread;
  const spreads = [];
  for (let index = 0; index < faces.length; index += 2) {
    spreads.push({ id: String(index), left: faces[index], right: faces[index + 1] });
  }
  fillPicker(pagePicker, spreads, String(rightIndex), ({ left, right }) => faceName(left) + ' / ' + faceName(right));
  previousSpread.disabled = rightIndex === 0;
  nextSpread.disabled = rightIndex === faces.length - 2;
}

function renderPageSettings() {
  const index = book.sheets.indexOf(sheet());
  byId('page-up').disabled = index <= 0;
  byId('page-down').disabled = index < 0 || index === book.sheets.length - 1;
  byId('open-book').href = `/?page=${encodeURIComponent(sheetId)}&side=${side}`;
  const selection = new URLSearchParams({ page: sheetId, side });
  history.replaceState(null, '', `${location.pathname}?${selection}`);
  byId('page-name').value = sheet().title;
  byId('paper').value = sheet().design;
  byId('bookmarks-title').textContent = activeView.position === 'left' ? 'Left page bookmarks' : 'Right page bookmarks';
  if (!bookmark()) bookmarkId = page().bookmarks[0]?.id || '';
  renderBookmarkFields();
  highlightBookmark();
  renderLayerSettings();
}

function renderBookmarkDrawing() {
  const selected = bookmark();
  if (!selected) return;

  const layout = bookmarkStroke ?? BookData.bookmarkSymbolLayout(selected);
  bookmarkPreview.dataset.edge = selected.edge;
  const fold = activeView.position === 'left' ? -1 : 1;
  bookmarkPreview.dataset.fold = String(fold);
  bookmarkPreview.style.setProperty('--preview-fold', fold);
  bookmarkPreview.style.setProperty('--bookmark-length', layout.length);
  byId('bookmark-art').dataset.color = BookData.bookmarkColor(selected);
  const symbol = previewStrokes(selected.symbol ??= [], bookmarkCanvas);
  BookData.drawBookmarkSymbol(bookmarkCanvas, { ...selected, symbol }, layout);
}

function renderBookmarkSize(selected) {
  const values = { length: selected.length ?? 100, protrusion: BookData.bookmarkProtrusion(selected) };
  for (const [key, value] of Object.entries(values)) {
    const slider = byId('bookmark-' + key);
    slider.value = value;
    slider.setAttribute('aria-valuetext', value + '%');
    byId('bookmark-' + key + '-value').textContent = value + '%';
  }
}

function renderBookmarkFields() {
  const selected = bookmark();
  byId('bookmark-fields').hidden = !selected;
  if (!selected) return;

  fillPicker(bookmarkPicker, page().bookmarks, bookmarkId, (item, index) => item.label.trim() || `Bookmark ${index + 1}`);
  byId('bookmark-color').value = BookData.bookmarkColor(selected);
  renderBookmarkSize(selected);
  renderBookmarkDrawing();
}

function contentFor(view) {
  return openedSpread[view.position].content;
}

function selectedLayer(content = page()) {
  const layers = BookData.layers(content);
  return layers.find(layer => layer.id === selectedLayers.get(content)) ??
    layers.find(layer => layer.id === 'ink');
}

function inkLayer(view) {
  const content = contentFor(view);
  const selected = selectedLayer(content);
  if (selected?.type === 'ink') return selected.visible ? selected : null;
  return BookData.layers(content).findLast(layer => layer.type === 'ink' && layer.visible);
}

function chooseInkLayer(view) {
  const layer = inkLayer(view);
  if (layer) {
    if (selectedLayer() !== layer) selectLayer(layer.id, 'page');
  } else {
    status.textContent = 'Show an ink layer to draw on it.';
  }
  return layer;
}

function renderLayerSettings() {
  const content = page();
  const layers = BookData.layers(content);
  const layer = selectedLayer(content);
  const index = layers.indexOf(layer);
  byId('layers-title').textContent = activeView.position === 'left' ? 'Left page layers' : 'Right page layers';
  fillPicker(layerPicker, [...layers].reverse(), layer.id, item => item.name + (item.visible ? '' : ' (hidden)'));
  byId('layer-name').value = layer.name;
  byId('layer-up').disabled = index === layers.length - 1;
  byId('layer-down').disabled = index === 0;
  byId('layer-visibility').textContent = layer.visible ? 'Hide layer' : 'Show layer';
  byId('remove-layer').disabled = layer.id === 'ink' || layer.id === 'text';
  byId('image-settings').hidden = layer.type !== 'image';
  if (layer.type === 'image') updateZoomControl(layer);
  highlightImage();
}

function updateZoomControl(layer) {
  const zoom = Math.round(layer.scale * 100);
  byId('image-zoom').value = zoom;
  byId('image-zoom').setAttribute('aria-valuetext', zoom + '%');
  byId('image-zoom-value').textContent = zoom + '%';
}

function highlightImage() {
  const selected = selectedLayer();
  for (const view of views) {
    for (const mark of view.artwork.querySelectorAll('.editor-image')) {
      mark.dataset.selected = String(tool === 'select' && view === activeView && mark.dataset.layer === selected.id);
    }
  }
}

function selectLayer(id, surface = 'layers') {
  if (selectedLayer().id !== id) clearLasso();
  selectedLayers.set(page(), id);
  drawingSurface = surface;
  renderLayerSettings();
}

function layerSnapshot(content) {
  return {
    selection: selectedLayer(content).id,
    layers: BookData.layers(content).map(layer => ({ ...layer }))
  };
}

function restoreLayers(content, snapshot) {
  content.layers = snapshot.layers.map(layer => ({ ...layer }));
  selectedLayers.set(content, snapshot.selection);
}

function updateLayerViews(content) {
  for (const view of views) {
    if (contentFor(view) === content) renderArtwork(view);
  }
  if (page() === content) renderLayerSettings();
}

function commitLayers(content, before, message) {
  save(message);
  const history = layerHistory.get(content) ?? { undo: [], redo: [] };
  history.undo.push({ before, after: layerSnapshot(content) });
  if (history.undo.length > 50) history.undo.shift();
  history.redo.length = 0;
  layerHistory.set(content, history);
}

function editLayers(change, message) {
  if (gesture || bookmarkStroke || lassoGesture) return;
  clearLasso();
  drawingSurface = 'layers';
  const content = page();
  const before = layerSnapshot(content);
  change(BookData.layers(content), selectedLayer(content));
  updateLayerViews(content);
  commitLayers(content, before, message);
}

function changeLayerHistory(redo) {
  const content = page();
  const history = layerHistory.get(content);
  const change = history?.[redo ? 'redo' : 'undo'].pop();
  if (!change) return;
  clearLasso();
  restoreLayers(content, redo ? change.after : change.before);
  updateLayerViews(content);
  history[redo ? 'undo' : 'redo'].push(change);
  save(redo ? 'Layer change redone.' : 'Layer change undone.');
}

function renderArtwork(view) {
  const content = contentFor(view);
  view.layerNodes.clear();
  for (const layer of BookData.layers(content)) {
    if (!layer.visible) continue;
    let mark;
    if (layer.type === 'ink') {
      mark = document.createElement('canvas');
      mark.width = 650;
      mark.height = 900;
      mark.className = 'paper-ink';
      mark.setAttribute('aria-label', layer.name + ' drawing');
    } else if (layer.type === 'text') {
      mark = editorTextMark(content.text);
    } else if (layer.type === 'image') {
      mark = BookData.imageMark(layer, true);
      mark.classList.add('editor-image');
      const handle = document.createElement('span');
      handle.className = 'image-resize';
      handle.setAttribute('aria-hidden', 'true');
      mark.append(handle);
    } else {
      continue;
    }
    mark.dataset.layer = layer.id;
    view.layerNodes.set(layer.id, mark);
  }
  view.artwork.replaceChildren(...view.layerNodes.values());
  for (const layer of BookData.layers(content)) {
    if (layer.type === 'ink' && layer.visible) renderInk(view, layer);
  }
  highlightImage();
}

function editorTextMark(text) {
  const mark = BookData.textMark(text);
  mark.classList.add('editor-text');
  mark.hidden = !text.value;
  return mark;
}

function renderText(view) {
  const current = view.layerNodes.get('text');
  if (!current) return;
  const mark = editorTextMark(contentFor(view).text);
  current.replaceWith(mark);
  view.layerNodes.set('text', mark);
}

function renderInk(view = activeView, layer = inkLayer(view)) {
  if (!layer) return;
  const canvas = view.layerNodes.get(layer.id);
  if (!canvas) return;
  const strokes = BookData.layerStrokes(contentFor(view), layer);
  BookData.drawInk(canvas, previewStrokes(strokes, view.stage, strokes));
}

function moveLayer(direction) {
  editLayers((layers, layer) => {
    const index = layers.indexOf(layer);
    const destination = index + direction;
    if (destination < 0 || destination >= layers.length) return;
    layers.splice(index, 1);
    layers.splice(destination, 0, layer);
  }, 'Layer order saved.');
}

async function importImages(files, content) {
  let added = 0;
  let failed = 0;
  status.textContent = 'Adding images…';
  for (const file of files) {
    try {
      if (!/^image\/(?:png|jpeg|webp|gif|avif)$/.test(file.type) || file.size > 32 * 1024 * 1024) {
        throw new Error('Unsupported image');
      }
      const bitmap = await createImageBitmap(file);
      const aspect = bitmap.width / bitmap.height;
      bitmap.close();
      const id = crypto.randomUUID();
      await BookData.storeImage(id, file);
      const before = layerSnapshot(content);
      BookData.layers(content).push({
        id, type: 'image', name: file.name.slice(0, 70), visible: true,
        x: 0.5, y: 0.5, width: Math.min(0.65, 0.65 * aspect * 900 / 650), aspect, scale: 1
      });
      if (!(gesture || bookmarkStroke || lassoGesture)) {
        selectedLayers.set(content, id);
        if (page() === content) {
          clearLasso();
          setTool('select', 'layers');
        }
        updateLayerViews(content);
      } else {
        for (const view of views) {
          if (contentFor(view) === content) pendingArtwork.add(view);
        }
      }
      commitLayers(content, before, 'Image added.');
      added++;
    } catch {
      failed++;
    }
  }
  if (saveConflict) return;
  status.textContent = failed
    ? (added ? added + ' added. ' : '') + 'Some images could not be saved. Use supported images up to 32 MB each.'
    : (queuedSave ? 'Saving changes…' : (added === 1 ? 'Image added.' : added + ' images added.'));
}

function renderSpread() {
  for (const view of views) {
    const { position, paper, arrows } = view;
    const face = openedSpread[position];
    BookData.drawPaperArt(paper, face);
    arrows.replaceChildren();
    if (!face.sheet.endpaper) {
      const index = openedSpread.rightIndex - Number(position === 'left');
      const turn = document.createElement('button');
      turn.type = 'button';
      turn.className = 'turn ' + (position === 'left' ? 'turn-back' : 'turn-forward');
      turn.setAttribute('aria-label', position === 'left' ? 'Previous spread' : 'Next spread');
      turn.addEventListener('click', event => {
        const keyboard = event.detail === 0;
        selectSpread(openedSpread.rightIndex + (position === 'left' ? -2 : 2));
        if (keyboard) (arrows.querySelector('.turn') ?? spreadElement.querySelector('.turn'))?.focus();
      });
      turn.style.setProperty('--arrow-art', 'url("' + BookData.arrowArt[index % BookData.arrowArt.length] + '")');
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      turn.append(arrow);
      arrows.append(turn);
    }
    renderArtwork(view);
  }
  renderMarks();
}

function highlightBookmark() {
  for (const view of views) {
    for (const tab of view.marks.querySelectorAll('.page-bookmark')) {
      tab.setAttribute('aria-pressed', String(view === activeView && tab.dataset.bookmark === bookmarkId));
    }
  }
}

function renderMarks() {
  const { allFaces, rightIndex } = openedSpread;
  const items = { left: [], right: [] };
  const records = allFaces.flatMap((face, index) => face.content.bookmarks.map(bookmark => ({ face, index: index - 1, bookmark })));
  const { width, height } = views[0].stage.getBoundingClientRect();
  for (const { mark, edge, slot } of BookData.bookmarkSlots(records, width, height)) {
    const onLeft = mark.index < rightIndex;
    const position = onLeft ? 'left' : 'right';
    if (mark.face !== openedSpread[position]) continue;
    const tab = BookData.bookmarkMark(mark.bookmark, mark.face.sheet.id, mark.face.side);
    tab.dataset.covered = 'false';
    tab.setAttribute('aria-label', mark.bookmark.label.trim() || 'Bookmark');
    BookData.placeBookmark(tab, BookData.bookmarkPlacement(edge, slot, width, height, onLeft));
    items[position].push(tab);
  }

  for (const view of views) view.marks.replaceChildren(...items[view.position]);
  highlightBookmark();
}

function activatePage(view) {
  if (view === activeView) return true;
  if (gesture || bookmarkStroke || lassoGesture) return false;
  setActivePage(view);
  return true;
}

function setActivePage(view, selectedBookmark = '') {
  clearLasso();
  activeView = view;
  const face = openedSpread[view.position];
  sheetId = face.sheet.id;
  side = face.side;
  bookmarkId = selectedBookmark;
  drawingSurface = selectedBookmark ? 'bookmark' : 'page';
  renderPageSettings();
}

function renderPage() {
  if (sheet().endpaper) side = 'front';
  openedSpread = BookData.openSpread(book, sheetId, side);
  activeView = views.find(view => view.position === openedSpread.selectedSide);
  renderPageList();
  renderSpread();
  renderPageSettings();
}

function selectPage(id, pageSide = 'front') {
  clearLasso();
  gesture = null;
  drawingSurface = 'page';
  sheetId = id;
  side = pageSide;
  bookmarkId = '';
  renderPage();
}

function movePage(direction) {
  const index = book.sheets.indexOf(sheet());
  const destination = index + direction;
  if (index < 0 || destination < 0 || destination >= book.sheets.length) return;
  clearLasso();
  const [moved] = book.sheets.splice(index, 1);
  book.sheets.splice(destination, 0, moved);
  renderPage();
  save('Sheet order saved.');
}

function addBookmark() {
  clearLasso();
  const items = page().bookmarks;
  let number = items.length + 1;
  while (items.some(item => item.label === `Bookmark ${number}`)) number++;
  const item = { id: crypto.randomUUID(), label: `Bookmark ${number}`, color: 'blue', edge: 'right', position: 0.3 };
  items.push(item);
  bookmarkId = item.id;
  drawingSurface = 'bookmark';
  renderBookmarkFields();
  renderMarks();
  bookmarkPicker.focus();
  save('Bookmark added.');
}

function selectBookmark(id) {
  if (id !== bookmarkId) clearLasso();
  bookmarkId = id;
  drawingSurface = 'bookmark';
  renderBookmarkFields();
  highlightBookmark();
}

function setTool(next, surface = 'page') {
  if (tool !== next) clearLasso();
  drawingSurface = surface;
  tool = next;
  highlightImage();
  for (const { stage } of views) stage.dataset.tool = tool;
  bookmarkPreview.dataset.tool = tool;
  bookmarkLasso.setAttribute('aria-pressed', String(tool === 'lasso'));
  for (const button of document.querySelectorAll('button[data-tool]')) {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  }
}

function surfacePoint(rect, event) {
  return [
    Math.round(clamp((event.clientX - rect.left) / rect.width, 0, 1) * 10000) / 10000,
    Math.round(clamp((event.clientY - rect.top) / rect.height, 0, 1) * 10000) / 10000
  ];
}

function isIgnoredTouch(event) {
  return event.pointerType === 'touch' && (ignoreTouch.checked || performance.now() - lastPenInput < 350);
}

function isPenEraser(event) {
  return event.pointerType === 'pen' && (event.button === 5 || (event.buttons & 32) !== 0);
}

for (const surface of [...views.map(view => view.stage), bookmarkCanvas]) {
  for (const type of ['pointerover', 'pointerdown', 'pointermove', 'pointerup']) {
    surface.addEventListener(type, event => {
      if (event.pointerType === 'pen') lastPenInput = performance.now();
    });
  }
  surface.addEventListener('contextmenu', event => {
    if (surface === bookmarkCanvas || tool !== 'select' || event.pointerType === 'pen') event.preventDefault();
  });
}

function collectInk(points, surface, event, bookmarkDrawing) {
  const rect = surface.getBoundingClientRect();
  const samples = event.getCoalescedEvents?.();
  for (const sample of samples?.length ? samples : [event]) {
    const position = surfacePoint(rect, sample);
    const point = bookmarkDrawing ? bookmarkPoint(position) : position;
    if (bookmarkDrawing) {
      const { length, scale } = bookmarkDrawing;
      point[0] = 1 + (point[0] - 1) * length / scale;
      point[1] = 0.5 + (point[1] - 0.5) / scale;
    }
    if (event.pointerType === 'pen') point.push(Math.round(clamp(sample.pressure, 0, 1) * 100) / 100);
    const last = points.at(-1);
    if (!last || last[0] !== point[0] || last[1] !== point[1] || last[2] !== point[2]) points.push(point);
  }
}

function scheduleDraw(render) {
  if (!pendingDraws.size) {
    requestAnimationFrame(() => {
      for (const draw of pendingDraws) draw();
      pendingDraws.clear();
    });
  }
  pendingDraws.add(render);
}

function bookmarkPoint([x, y]) {
  if (bookmarkPreview.dataset.fold === '-1') x = 1 - x;
  if (bookmarkPreview.dataset.edge === 'top') return [1 - y, x];
  if (bookmarkPreview.dataset.edge === 'bottom') return [y, 1 - x];
  return [x, y];
}

function lassoPoint(surface, event) {
  const position = surfacePoint(surface.getBoundingClientRect(), event);
  return surface === bookmarkCanvas ? bookmarkPoint(position) : position;
}

function lassoBounds(polygon) {
  return polygon.reduce(([left, top, right, bottom], [x, y]) => [
    Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)
  ], [1, 1, 0, 0]);
}

function containsLassoPoint(polygon, [x, y]) {
  let inside = false;
  for (let i = 0, previous = polygon.length - 1; i < polygon.length; previous = i++) {
    const [xa, ya] = polygon[previous];
    const [xb, yb] = polygon[i];
    if ((ya > y) !== (yb > y) && x < (xb - xa) * (y - ya) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}

function lassoMove(selection, offset) {
  if (!selection.layout) return { move: { polygon: selection.polygon, offset } };
  const { length, scale } = selection.layout;
  const polygon = selection.polygon.map(([x, y]) => [1 + (x - 1) * length / scale, 0.5 + (y - 0.5) / scale]);
  return { move: { polygon, offset: [offset[0] * length / scale, offset[1] / scale] } };
}

function previewStrokes(strokes, surface, target = strokes) {
  if (lassoGesture?.kind !== 'move' || lassoSelection?.surface !== surface || lassoSelection.strokes !== target) return strokes;
  const { offset } = lassoGesture;
  return offset.some(Boolean) ? [...strokes, lassoMove(lassoSelection, offset)] : strokes;
}

function renderLassoOutline() {
  if (!lassoSelection) return;
  const { outline, canvas, polygon } = lassoSelection;
  const [dx, dy] = lassoGesture?.offset ?? [0, 0];
  const points = polygon.map(([x, y]) => [x + dx, y + dy]);
  if (outline.width !== canvas.width || outline.height !== canvas.height) {
    outline.width = canvas.width;
    outline.height = canvas.height;
  }
  outline.hidden = points.length < 2;
  const context = outline.getContext('2d');
  context.clearRect(0, 0, outline.width, outline.height);
  BookData.traceSelection(context, outline, points, lassoGesture?.kind !== 'trace');
  const scale = outline.width / Math.max(1, outline.getBoundingClientRect().width);
  context.lineWidth = Math.max(1, Math.min(3, scale));
  context.setLineDash([]);
  context.strokeStyle = '#fff';
  context.stroke();
  context.setLineDash([4 * context.lineWidth, 3 * context.lineWidth]);
  context.strokeStyle = '#281c29';
  context.stroke();
}

function clearLasso() {
  const selection = lassoSelection;
  const moving = lassoGesture?.kind === 'move';
  lassoGesture = null;
  lassoSelection = null;
  if (!selection) return;
  selection.outline.hidden = true;
  if (moving) selection.render();
}

function bindLasso(surface, outline, view) {
  surface.addEventListener('pointerdown', event => {
    if (event.target.closest('.turn')) return;
    if (tool !== 'lasso' || isPenEraser(event)) return;
    if (event.button !== 0 || gesture || bookmarkStroke || lassoGesture || isIgnoredTouch(event)) return;
    if (view ? !activatePage(view) : !bookmark()) return;
    const layer = view ? chooseInkLayer(view) : null;
    if (view && !layer) return;
    const canvas = view ? view.layerNodes.get(layer.id) : bookmarkCanvas;
    const strokes = view ? BookData.layerStrokes(contentFor(view), layer) : (bookmark().symbol ??= []);
    const render = view ? () => renderInk(view, layer) : renderBookmarkDrawing;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.pointerType === 'pen') lastPenInput = performance.now();

    drawingSurface = view ? 'page' : 'bookmark';
    surface.focus({ preventScroll: true });
    const point = lassoPoint(surface, event);
    if (lassoSelection?.surface === surface && containsLassoPoint(lassoSelection.polygon, point)) {
      lassoGesture = { kind: 'move', pointer: event.pointerId, start: point, offset: [0, 0] };
    } else {
      clearLasso();
      const layout = surface === bookmarkCanvas ? BookData.bookmarkSymbolLayout(bookmark()) : null;
      lassoSelection = { surface, canvas, outline, render, strokes, polygon: [point], layout };
      lassoGesture = { kind: 'trace', pointer: event.pointerId };
    }
    surface.setPointerCapture(event.pointerId);
  }, true);

  surface.addEventListener('pointermove', event => {
    if (lassoGesture?.pointer !== event.pointerId || lassoSelection?.surface !== surface) return;
    const point = lassoPoint(surface, event);
    if (lassoGesture.kind === 'trace') {
      const [x, y] = lassoSelection.polygon.at(-1);
      if (Math.hypot(x - point[0], y - point[1]) >= 0.002) lassoSelection.polygon.push(point);
    } else {
      const [left, top, right, bottom] = lassoBounds(lassoSelection.polygon);
      const [x, y] = lassoGesture.start;
      lassoGesture.offset = [clamp(point[0] - x, -left, 1 - right), clamp(point[1] - y, -top, 1 - bottom)];
      scheduleDraw(lassoSelection.render);
    }
    scheduleDraw(renderLassoOutline);
  });

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    surface.addEventListener(type, event => {
      if (lassoGesture?.pointer !== event.pointerId || lassoSelection?.surface !== surface) return;
      if (type !== 'pointerup') {
        clearLasso();
        flushArtwork();
        return;
      }

      const finished = lassoGesture;
      lassoGesture = null;
      if (finished.kind === 'trace') {
        const { polygon } = lassoSelection;
        const [left, top, right, bottom] = lassoBounds(polygon);
        if (polygon.length < 3 || right - left < 0.005 || bottom - top < 0.005) clearLasso();
        else {
          status.textContent = 'Drag inside the selection to move it.';
          renderLassoOutline();
        }
      } else {
        const [dx, dy] = finished.offset;
        if (dx || dy) {
          addStroke(lassoSelection.strokes, lassoMove(lassoSelection, finished.offset));
          lassoSelection.polygon = lassoSelection.polygon.map(([x, y]) => [x + dx, y + dy]);
          lassoSelection.render();
          if (surface === bookmarkCanvas) renderMarks();
          save('Selection moved.');
        }
        renderLassoOutline();
      }
      flushArtwork();
    });
  }
}

function startImageDrag(view, mark, event) {
  selectLayer(mark.dataset.layer);
  const layer = selectedLayer();
  const content = contentFor(view);
  const before = layerSnapshot(content);
  const rect = view.stage.getBoundingClientRect();
  const [x, y] = surfacePoint(rect, event);
  const resize = event.target.closest('.image-resize');
  const radius = Math.hypot((x - layer.x) * rect.width, (y - layer.y) * rect.height);
  gesture = {
    pointer: event.pointerId, kind: resize ? 'imageZoom' : 'imageMove',
    item: layer, content, before, mark,
    offsetX: x - layer.x, offsetY: y - layer.y,
    startScale: layer.scale, radius: Math.max(1, radius)
  };
  event.preventDefault();
}

function dragImage(gesture, x, y, rect) {
  const { item, mark } = gesture;
  if (gesture.kind === 'imageZoom') {
    const radius = Math.hypot((x - item.x) * rect.width, (y - item.y) * rect.height);
    item.scale = clamp(gesture.startScale * radius / gesture.radius, 0.1, 3);
    updateZoomControl(item);
  } else {
    item.x = clamp(x - gesture.offsetX, 0.03, 0.97);
    item.y = clamp(y - gesture.offsetY, 0.03, 0.97);
  }
  BookData.placeImage(mark, item);
}

function finishImageDrag(drag, canceled) {
  const { before, item, content } = drag;
  if (canceled) {
    restoreLayers(content, before);
    updateLayerViews(content);
    return;
  }
  const original = before.layers.find(layer => layer.id === item.id);
  if (item.x === original.x && item.y === original.y && item.scale === original.scale) return;
  commitLayers(content, before, drag.kind === 'imageMove' ? 'Image position saved.' : 'Image zoom saved.');
}

function flushArtwork() {
  if (gesture || bookmarkStroke || lassoGesture) return;
  for (const view of pendingArtwork) renderArtwork(view);
  pendingArtwork.clear();
}

function transferBookmark(drag, destination) {
  const current = contentFor(drag.view).bookmarks;
  const target = contentFor(destination).bookmarks;
  current.splice(current.indexOf(drag.item), 1);
  const index = destination === drag.source ? drag.index : target.length;
  target.splice(index, 0, drag.item);
  drag.view = destination;
  setActivePage(destination, drag.item.id);
}

function dragBookmark(drag, event) {
  const [left, right] = views;
  const leftRect = left.stage.getBoundingClientRect();
  const rightRect = right.stage.getBoundingClientRect();
  const onLeft = event.clientX < (leftRect.right + rightRect.left) / 2;
  const destination = onLeft ? left : right;
  const [x, y] = surfacePoint(onLeft ? leftRect : rightRect, event);
  const outer = onLeft ? ['left', x, y] : ['right', 1 - x, y];
  const across = onLeft ? 1 - x : x;
  const sides = [outer, ['top', y, across], ['bottom', 1 - y, across]];
  const [edge, , position] = sides.reduce((nearest, side) => side[1] < nearest[1] ? side : nearest);
  Object.assign(drag.item, { edge, position: clamp(position, 0.1, 0.9) });
  if (destination !== drag.view) transferBookmark(drag, destination);
  renderBookmarkSize(drag.item);
  renderBookmarkDrawing();
  renderMarks();
}

function finishBookmarkDrag(drag, canceled) {
  if (canceled) {
    Object.assign(drag.item, drag.original);
    if (drag.view !== drag.source) transferBookmark(drag, drag.source);
    renderBookmarkFields();
    renderMarks();
    return;
  }
  save(drag.view === drag.source ? 'Bookmark position saved.' : 'Bookmark moved to the facing page.');
}

function bindPageStage(view) {
  const { stage, marks, outline } = view;
  const redraw = () => renderInk(view);
  bindLasso(stage, outline, view);

  stage.addEventListener('pointerdown', event => {
    if (event.target.closest('.turn')) return;
    const penEraser = isPenEraser(event);
    if (gesture || bookmarkStroke || lassoGesture || isIgnoredTouch(event) || (event.button !== 0 && !penEraser)) return;
    if (!activatePage(view)) return;
    stage.focus({ preventScroll: true });
    if (tool === 'lasso' && penEraser) clearLasso();
    const tab = event.target.closest('.page-bookmark');
    const image = event.target.closest('.editor-image');
    if (!tab) drawingSurface = 'page';
    if (tab && !penEraser) {
      selectBookmark(tab.dataset.bookmark);
      const item = bookmark();
      gesture = {
        pointer: event.pointerId, kind: 'bookmark', item, source: view, view,
        index: page().bookmarks.indexOf(item), original: { edge: item.edge, position: item.position }
      };
    } else if (image && tool === 'select' && !penEraser) {
      startImageDrag(view, image, event);
    } else if (tool === 'pen' || tool === 'eraser' || penEraser) {
      const layer = chooseInkLayer(view);
      if (!layer) return;
      drawingSurface = 'page';
      const erase = tool === 'eraser' || penEraser;
      const stroke = {
        erase,
        width: Number(byId('ink-width').value) * (erase ? 2 : 1),
        color: byId('ink-color').value,
        points: []
      };
      event.preventDefault();
      collectInk(stroke.points, stage, event);
      addStroke(BookData.layerStrokes(contentFor(view), layer), stroke);
      gesture = { pointer: event.pointerId, kind: 'ink', stroke };
      redraw();
    } else if (event.target.closest('.editor-text')) {
      const [x, y] = surfacePoint(stage.getBoundingClientRect(), event);
      const text = page().text;
      gesture = { pointer: event.pointerId, kind: 'text', offsetX: x - text.x, offsetY: y - text.y };
    } else {
      return;
    }
    stage.setPointerCapture(event.pointerId);
  });

  stage.addEventListener('pointermove', event => {
    if (gesture?.pointer !== event.pointerId) return;
    if (gesture.kind === 'ink') {
      collectInk(gesture.stroke.points, stage, event);
      scheduleDraw(redraw);
      return;
    }
    if (gesture.kind === 'bookmark') {
      dragBookmark(gesture, event);
      return;
    }

    const rect = stage.getBoundingClientRect();
    const [x, y] = surfacePoint(rect, event);
    if (gesture.kind === 'imageMove' || gesture.kind === 'imageZoom') {
      dragImage(gesture, x, y, rect);
    } else {
      const text = page().text;
      text.x = clamp(x - gesture.offsetX, 0.05, 0.25);
      text.y = clamp(y - gesture.offsetY, 0.05, 0.85);
      renderText(view);
    }
  });

  for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(eventName, event => {
      if (gesture?.pointer !== event.pointerId) return;
      const finished = gesture;
      gesture = null;
      if (finished.kind === 'imageMove' || finished.kind === 'imageZoom') {
        finishImageDrag(finished, eventName !== 'pointerup');
      } else if (finished.kind === 'bookmark') {
        finishBookmarkDrag(finished, eventName !== 'pointerup');
      } else {
        const message = { ink: 'Drawing saved.', text: 'Text position saved.' };
        save(message[finished.kind]);
      }
      flushArtwork();
    });
  }

  marks.addEventListener('click', event => {
    if (isIgnoredTouch(event)) return;
    const tab = event.target.closest('.page-bookmark');
    if (tab && activatePage(view)) selectBookmark(tab.dataset.bookmark);
  });

  stage.addEventListener('dblclick', event => {
    if (tool !== 'select') return;
    const text = document.elementFromPoint(event.clientX, event.clientY)?.closest('.editor-text');
    if (text && stage.contains(text)) openTextEditor(view);
  });
}

function selectSpread(index) {
  const { allFaces, rightIndex } = openedSpread;
  if (gesture || bookmarkStroke || lassoGesture) {
    pagePicker.value = String(rightIndex);
    return;
  }
  if (index === rightIndex || index < 0 || index >= allFaces.length - 1) return;
  const right = allFaces[index + 1];
  const face = right.sheet.endpaper ? allFaces[index] : right;
  selectPage(face.sheet.id, face.side);
}

pagePicker.addEventListener('change', () => selectSpread(Number(pagePicker.value)));
previousSpread.addEventListener('click', () => selectSpread(openedSpread.rightIndex - 2));
nextSpread.addEventListener('click', () => selectSpread(openedSpread.rightIndex + 2));
byId('add-page').addEventListener('click', () => {
  const added = BookData.newSheet(
    `Sheet ${book.sheets.length + 1}`,
    sheet().design === 'original' ? 'torn' : 'original',
    book.sheets.length
  );
  const index = sheet().endpaper === 'last' ? book.sheets.length : book.sheets.indexOf(sheet()) + 1;
  book.sheets.splice(index, 0, added);
  selectPage(added.id);
  byId('page-name').focus();
  byId('page-name').select();
  save('Sheet added.');
});
byId('page-up').addEventListener('click', () => movePage(-1));
byId('page-down').addEventListener('click', () => movePage(1));
byId('page-name').addEventListener('input', event => {
  sheet().title = event.target.value;
  BookData.drawPaperArt(activeView.paper, openedSpread[activeView.position]);
  renderPageList();
  save();
});
byId('paper').addEventListener('change', event => {
  sheet().design = event.target.value;
  renderSpread();
  save();
});

for (const button of document.querySelectorAll('button[data-tool]')) {
  button.addEventListener('click', () => setTool(button.dataset.tool));
}
function addStroke(strokes, stroke) {
  redoStrokes.delete(strokes);
  strokes.push(stroke);
}

function changeDrawing(redo) {
  clearLasso();
  const isBookmark = drawingSurface === 'bookmark';
  const layer = inkLayer(activeView);
  const strokes = isBookmark ? bookmark()?.symbol : layer && BookData.layerStrokes(page(), layer);
  if (!strokes) return;

  const undone = redoStrokes.get(strokes) || [];
  const stroke = (redo ? undone : strokes).pop();
  if (!stroke) return;
  (redo ? strokes : undone).push(stroke);
  redoStrokes.set(strokes, undone);

  if (isBookmark) {
    renderBookmarkDrawing();
    renderMarks();
  } else {
    renderInk();
  }
  save(stroke.move ? (redo ? 'Move redone.' : 'Move undone.') : (redo ? 'Stroke restored.' : 'Stroke removed.'));
}


bookmarkLasso.addEventListener('click', () => setTool(tool === 'lasso' ? 'pen' : 'lasso', 'bookmark'));

const toolShortcut = { v: 'select', b: 'pen', e: 'eraser', l: 'lasso' };
document.addEventListener('keydown', event => {
  if (!book || event.defaultPrevented || event.isComposing || event.altKey) return;
  if (event.key === 'Escape' && lassoSelection) {
    clearLasso();
    status.textContent = 'Selection cleared.';
    event.preventDefault();
    return;
  }
  if (gesture || bookmarkStroke || lassoGesture) return;
  const key = event.key.toLowerCase();
  const command = event.ctrlKey || event.metaKey;
  if (event.target.closest('input, textarea, select, [contenteditable]') &&
      !(command && event.target.matches('#layer-picker, #image-zoom'))) return;
  if (command) {
    const redo = (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.shiftKey);
    if (key !== 'z' && !redo) return;
    event.preventDefault();
    if (drawingSurface === 'layers') changeLayerHistory(redo);
    else changeDrawing(redo);
    return;
  }

  if (!Object.hasOwn(toolShortcut, key)) return;
  event.preventDefault();
  setTool(toolShortcut[key], key === 'l' ? drawingSurface : 'page');
});

const textDialog = byId('text-dialog');
const textInput = byId('book-text');
const textSizeInput = byId('book-text-size');

function openTextEditor(view) {
  if (gesture || bookmarkStroke || lassoGesture || textDialog.open || !activatePage(view)) return;
  const { text } = contentFor(view);
  const pageName = view.position === 'left' ? 'left page' : 'right page';
  byId('text-dialog-title').textContent = (text.value ? 'Edit text on ' : 'Add text to ') + pageName;
  textInput.value = text.value;
  textSizeInput.value = text.value ? text.size : textSizeInput.defaultValue;
  textDialog.showModal();
  textInput.focus();
}

byId('add-text').addEventListener('click', () => openTextEditor(activeView));
byId('text-form').addEventListener('submit', event => {
  if (event.submitter?.value !== 'save') return;
  const content = contentFor(activeView);
  const { text } = content;
  const addingText = !text.value && Boolean(textInput.value);
  text.value = textInput.value;
  text.size = textSizeInput.valueAsNumber;
  if (addingText) {
    BookData.layers(content).find(layer => layer.id === 'text').visible = true;
    renderArtwork(activeView);
    renderLayerSettings();
  } else {
    renderText(activeView);
  }
  save('Page text saved.');
});

layerPicker.addEventListener('change', () => {
  if (gesture || bookmarkStroke || lassoGesture) return;
  selectLayer(layerPicker.value);
});
byId('layer-name').addEventListener('change', event => {
  const name = event.target.value.trim();
  if (!name || name === selectedLayer().name) {
    event.target.value = selectedLayer().name;
    return;
  }
  editLayers((layers, layer) => { layer.name = name; }, 'Layer name saved.');
});
byId('add-layer').addEventListener('click', () => {
  editLayers(layers => {
    let index = 2;
    while (layers.some(layer => layer.name === 'Ink ' + index)) index++;
    const layer = { id: crypto.randomUUID(), type: 'ink', name: 'Ink ' + index, visible: true, strokes: [] };
    layers.push(layer);
    selectedLayers.set(page(), layer.id);
  }, 'Ink layer added.');
});
byId('layer-up').addEventListener('click', () => moveLayer(1));
byId('layer-down').addEventListener('click', () => moveLayer(-1));
byId('layer-visibility').addEventListener('click', () => {
  editLayers((layers, layer) => { layer.visible = !layer.visible; }, 'Layer visibility saved.');
});
byId('remove-layer').addEventListener('click', () => {
  editLayers((layers, layer) => {
    if (layer.id === 'ink' || layer.id === 'text') return;
    layers.splice(layers.indexOf(layer), 1);
    selectedLayers.delete(page());
  }, 'Layer removed.');
});

const imageFile = byId('image-file');
byId('add-image').addEventListener('click', () => imageFile.click());
imageFile.addEventListener('change', () => {
  const files = [...imageFile.files];
  imageFile.value = '';
  if (files.length) importImages(files, page());
});

const imageZoom = byId('image-zoom');
imageZoom.addEventListener('input', () => {
  const content = page();
  const layer = selectedLayer();
  if (layer.type !== 'image' || gesture || lassoGesture || bookmarkStroke) return;
  if (zoomStart?.layer !== layer) zoomStart = { content, layer, before: layerSnapshot(content) };
  layer.scale = Number(imageZoom.value) / 100;
  const mark = activeView.layerNodes.get(layer.id);
  if (mark) BookData.placeImage(mark, layer);
  updateZoomControl(layer);
  drawingSurface = 'layers';
});
imageZoom.addEventListener('change', () => {
  if (!zoomStart) return;
  const { content, before } = zoomStart;
  zoomStart = undefined;
  commitLayers(content, before, 'Image zoom saved.');
});

byId('add-bookmark').addEventListener('click', addBookmark);
bookmarkPicker.addEventListener('change', () => selectBookmark(bookmarkPicker.value));
const bookmarkFields = {
  'bookmark-color': 'color',
  'bookmark-length': 'length',
  'bookmark-protrusion': 'protrusion'
};
for (const [id, key] of Object.entries(bookmarkFields)) {
  byId(id).addEventListener('input', event => {
    const value = event.target.value;
    const selected = bookmark();
    if (key === 'length' && lassoSelection?.surface === bookmarkCanvas) clearLasso();
    selected[key] = key === 'color' ? value : Number(value);
    renderBookmarkSize(selected);
    renderBookmarkDrawing();
    renderMarks();
    save();
  });
}
const bookmarkDialog = byId('bookmark-dialog');
const symbolWorkspace = byId('bookmark-symbol-workspace');
const expandBookmark = byId('expand-bookmark-preview');
const symbolWorkspaceHome = symbolWorkspace.parentElement;
const symbolWorkspaceNext = symbolWorkspace.nextElementSibling;
expandBookmark.addEventListener('click', () => {
  if (gesture || bookmarkStroke || lassoGesture) return;
  bookmarkDialog.append(symbolWorkspace);
  expandBookmark.hidden = true;
  bookmarkDialog.showModal();
  bookmarkCanvas.focus();
});
bookmarkDialog.addEventListener('close', () => {
  symbolWorkspaceHome.insertBefore(symbolWorkspace, symbolWorkspaceNext);
  expandBookmark.hidden = false;
  expandBookmark.focus();
});

bookmarkCanvas.addEventListener('focus', () => {
  drawingSurface = 'bookmark';
});

bookmarkCanvas.addEventListener('pointerdown', event => {
  const selected = bookmark();
  const erase = isPenEraser(event);
  if (!selected || gesture || bookmarkStroke || lassoGesture || isIgnoredTouch(event) || (event.button !== 0 && !erase)) return;
  if (tool === 'lasso' && erase) clearLasso();
  event.preventDefault();
  drawingSurface = 'bookmark';
  bookmarkCanvas.focus({ preventScroll: true });
  const points = [];
  bookmarkStroke = { pointer: event.pointerId, points, ...BookData.bookmarkSymbolLayout(selected) };
  collectInk(points, bookmarkCanvas, event, bookmarkStroke);
  addStroke((selected.symbol ??= []), { erase, points });
  bookmarkCanvas.setPointerCapture(event.pointerId);
  renderBookmarkDrawing();
});

bookmarkCanvas.addEventListener('pointermove', event => {
  if (bookmarkStroke?.pointer !== event.pointerId) return;
  collectInk(bookmarkStroke.points, bookmarkCanvas, event, bookmarkStroke);
  scheduleDraw(renderBookmarkDrawing);
});

for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  bookmarkCanvas.addEventListener(eventName, event => {
    if (bookmarkStroke?.pointer !== event.pointerId) return;
    bookmarkStroke = null;
    renderBookmarkDrawing();
    renderMarks();
    save('Bookmark symbol saved.');
    flushArtwork();
  });
}


byId('remove-bookmark').addEventListener('click', () => {
  clearLasso();
  const items = page().bookmarks;
  items.splice(items.indexOf(bookmark()), 1);
  bookmarkId = items[0]?.id || '';
  renderBookmarkFields();
  renderMarks();
  byId('add-bookmark').focus();
  save('Bookmark removed.');
});

enlargePage.addEventListener('click', () => {
  const enlarged = spreadElement.closest('main').toggleAttribute('data-enlarged');
  enlargePage.setAttribute('aria-pressed', String(enlarged));
});

for (const view of views) bindPageStage(view);
bindLasso(bookmarkCanvas, byId('bookmark-lasso-outline'));

async function openSharedEditor() {
  retrySave.hidden = true;
  let saved;
  try {
    saved = await BookData.fetchBook(true);
  } catch {
    status.textContent = 'Could not load the shared book.';
    retrySave.hidden = false;
    return;
  }
  sharedRevision = saved.revision;
  const draft = readDraft();
  const resume = draft?.book && (draft.revision === sharedRevision || draft.attemptId === sharedRevision);
  book = (resume ? draft.book : saved.book) ?? BookData.newBook();
  sheetId = editableSheets().find(sheet => sheet.id === requested.get('page'))?.id || book.sheets[0].id;
  renderPage();
  new ResizeObserver(renderMarks).observe(views[0].stage);
  layout.inert = false;
  status.textContent = draft?.book && !resume
    ? 'Loaded the latest shared book. A different unsaved copy is stored in this browser.'
    : 'Changes save for all visitors.';
  if (resume) save();
}

retrySave.addEventListener('click', () => {
  if (book) publishChanges();
  else openSharedEditor();
});
addEventListener('online', publishChanges);
addEventListener('beforeunload', event => {
  if (!queuedSave) return;
  event.preventDefault();
  event.returnValue = true;
});
openSharedEditor();
