(() => {
  'use strict';
  const publishedKey = 'crazyland-book-published-revision';
  const draftKey = 'crazyland-book-unsaved-draft';
  const paper = {
    original: { src: '/book-assets/paper-original.png', alt: 'Parchment with a worn, rounded upper corner' },
    torn: { src: '/book-assets/paper-torn.png', alt: 'Parchment with a torn upper edge' }
  };
  const arrowArt = ['/book-assets/arrow1.png', '/book-assets/arrow2.png', '/book-assets/arrow3.png'];
  const bookmarkColors = new Set(['blue', 'pink', 'green', 'yellow']);

  function newSide() {
    return { text: { value: '', size: 40, x: 0.13, y: 0.15 }, bookmarks: [], strokes: [] };
  }

  function paperFlippedAt(index) {
    return index % 4 === 1 || index % 4 === 2;
  }

  function newSheet(title, design = 'original', index = 0) {
    return { id: crypto.randomUUID(), title, design, paperFlipped: paperFlippedAt(index), front: newSide(), back: newSide() };
  }

  function withEndpapers(book) {
    book.endpapers ??= {};
    book.endpapers.first ??= { id: 'endpaper-first', endpaper: 'first', title: 'First page', design: 'torn', front: newSide() };
    book.endpapers.last ??= { id: 'endpaper-last', endpaper: 'last', title: 'Last page', design: 'original', front: newSide() };
    return book;
  }

  function newBook() {
    const first = newSheet('Sheet 1');
    const second = newSheet('Sheet 2', 'torn', 1);
    first.id = 'page-1';
    second.id = 'page-2';
    return withEndpapers({ sheets: [first, second] });
  }

  async function bookRequest(path, options) {
    const response = await fetch(path, options);
    if (!response.ok) {
      const error = new Error('Book request failed.');
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function fetchBook(editor = false) {
    const response = await bookRequest(editor ? '/api/admin/book' : '/api/book');
    return response.json();
  }

  async function saveBook(body) {
    const response = await bookRequest('/api/admin/book', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    return response.json();
  }

  function layers(content) {
    return content.layers ??= [
      { id: 'ink', type: 'ink', name: 'Ink', visible: true },
      { id: 'text', type: 'text', name: 'Text', visible: true }
    ];
  }

  function layerStrokes(content, layer) {
    return layer.id === 'ink' ? content.strokes : layer.strokes;
  }

  // Keep one editable layer on its original page. Project only the portion
  // crossing the binding into the facing page's coordinate system.
  function facingLayers(content, offset) {
    const projections = [];
    for (const layer of layers(content)) {
      if (!layer.visible || layer.type === 'ink') continue;
      const text = layer.type === 'text';
      const item = text ? content.text : layer;
      if (text && !item.value) continue;
      const x = item.x + offset;
      const radius = text ? 0 : layer.width * layer.scale / 2;
      if (x + (text ? 0.75 : radius) <= 0 || x - radius >= 1) continue;
      projections.push({ layer, item: { ...item, x } });
    }
    return projections;
  }

  const imageURLs = new Map();
  const imageLoads = new Map();

  async function storeImage(id, image) {
    await bookRequest('/api/admin/book/images/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: { 'Content-Type': image.type },
      body: image
    });
    imageURLs.set(id, URL.createObjectURL(image));
  }

  async function loadImage(id, editor) {
    if (imageURLs.has(id)) return;
    if (!imageLoads.has(id)) {
      const base = editor ? '/api/admin/book/images/' : '/api/book/images/';
      const loading = bookRequest(base + encodeURIComponent(id))
        .then(response => response.blob())
        .then(image => imageURLs.set(id, URL.createObjectURL(image)))
        .finally(() => imageLoads.delete(id));
      imageLoads.set(id, loading);
    }
    return imageLoads.get(id);
  }

  async function prepareImages(book, editor = false) {
    const ids = [...endpaperFaces(book), ...faces(book)].flatMap(({ content }) =>
      (content.layers ?? []).filter(layer => layer.type === 'image').map(layer => layer.id));
    await Promise.allSettled(ids.map(id => loadImage(id, editor)));
  }

  function placeImage(mark, layer) {
    mark.style.left = (layer.x * 100) + '%';
    mark.style.top = (layer.y * 100) + '%';
    mark.style.width = (layer.width * layer.scale * 100) + '%';
  }

  function imageMark(layer, editor = false) {
    const mark = document.createElement('div');
    mark.className = 'paper-image';
    const image = document.createElement('img');
    image.alt = layer.name;
    image.draggable = false;
    image.style.aspectRatio = layer.aspect;
    const url = imageURLs.get(layer.id);
    if (url) image.src = url;
    else loadImage(layer.id, editor).then(() => {
      if (imageURLs.has(layer.id)) image.src = imageURLs.get(layer.id);
    }).catch(() => {});
    mark.append(image);
    placeImage(mark, layer);
    return mark;
  }

  // Page coordinates stay in units of one sheet even on a taller canvas.
  function unitHeight(canvas) {
    return canvas.pageUnitHeight ?? canvas.height;
  }

  function drawPressureStroke(ink, canvas, stroke) {
    ink.beginPath();
    let previous;
    for (const [x, y, pressure = 0.5] of stroke.points) {
      const px = x * canvas.width;
      const py = y * unitHeight(canvas);
      const radius = stroke.width * (0.35 + 1.3 * pressure) / 2;

      if (previous) {
        const dx = px - previous.x;
        const dy = py - previous.y;
        const length = Math.hypot(dx, dy);
        if (length) {
          const nx = dy / length;
          const ny = -dx / length;
          ink.moveTo(previous.x + nx * previous.radius, previous.y + ny * previous.radius);
          ink.lineTo(px + nx * radius, py + ny * radius);
          ink.lineTo(px - nx * radius, py - ny * radius);
          ink.lineTo(previous.x - nx * previous.radius, previous.y - ny * previous.radius);
          ink.closePath();
        }
      }

      ink.moveTo(px + radius, py);
      ink.arc(px, py, radius, 0, Math.PI * 2);
      ink.closePath();
      previous = { x: px, y: py, radius };
    }
    ink.fill();
  }

  function traceSelection(context, canvas, polygon, closed = true) {
    context.beginPath();
    for (const [index, [x, y]] of polygon.entries()) {
      if (index === 0) context.moveTo(x * canvas.width, y * unitHeight(canvas));
      else context.lineTo(x * canvas.width, y * unitHeight(canvas));
    }
    if (closed) context.closePath();
  }

  function moveDrawing(canvas, ink, { polygon, offset }) {
    let [left, top, right, bottom] = [canvas.width, canvas.height, 0, 0];
    for (const [x, y] of polygon) {
      left = Math.min(left, Math.floor(x * canvas.width));
      top = Math.min(top, Math.floor(y * unitHeight(canvas)));
      right = Math.max(right, Math.ceil(x * canvas.width));
      bottom = Math.max(bottom, Math.ceil(y * unitHeight(canvas)));
    }
    const cut = document.createElement('canvas');
    cut.width = right - left;
    cut.height = bottom - top;
    if (!cut.width || !cut.height) return;
    const cutInk = cut.getContext('2d');
    cutInk.translate(-left, -top);
    traceSelection(cutInk, canvas, polygon);
    cutInk.clip('evenodd');
    cutInk.drawImage(canvas, 0, 0);

    ink.save();
    ink.globalCompositeOperation = 'destination-out';
    ink.fillStyle = '#000';
    traceSelection(ink, canvas, polygon);
    ink.fill('evenodd');
    ink.globalCompositeOperation = 'source-over';
    ink.drawImage(cut, left + offset[0] * canvas.width, top + offset[1] * unitHeight(canvas));
    ink.restore();
  }

  function drawInk(canvas, strokes) {
    const ink = canvas.getContext('2d');
    ink.clearRect(0, 0, canvas.width, canvas.height);
    ink.lineCap = 'round';
    ink.lineJoin = 'round';
    for (const stroke of strokes) {
      if (stroke.move) {
        moveDrawing(canvas, ink, stroke.move);
        continue;
      }
      if (!stroke.points.length) continue;
      ink.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
      ink.lineWidth = stroke.width;
      ink.strokeStyle = stroke.color;
      ink.fillStyle = stroke.color;

      if (stroke.points[0].length === 3) {
        drawPressureStroke(ink, canvas, stroke);
        continue;
      }

      if (stroke.points.length === 1) {
        const [x, y] = stroke.points[0];
        ink.beginPath();
        ink.arc(x * canvas.width, y * unitHeight(canvas), stroke.width / 2, 0, Math.PI * 2);
        ink.fill();
        continue;
      }

      ink.beginPath();
      stroke.points.forEach(([x, y], index) => {
        if (index === 0) ink.moveTo(x * canvas.width, y * unitHeight(canvas));
        else ink.lineTo(x * canvas.width, y * unitHeight(canvas));
      });
      ink.stroke();
    }
    ink.globalCompositeOperation = 'source-over';
  }

  function bookmarkColor(bookmark) {
    return bookmarkColors.has(bookmark.color) ? bookmark.color : 'pink';
  }

  function bookmarkProtrusion(bookmark) {
    return bookmark.protrusion ?? (bookmark.edge === 'top' || bookmark.edge === 'bottom' ? 34 : 24);
  }

  function bookmarkSymbolLayout(bookmark) {
    const length = (bookmark.length ?? 100) / 100;
    let left = 0;
    let halfHeight = 0.5;
    for (const stroke of bookmark.symbol || []) {
      const points = Array.isArray(stroke) ? stroke : stroke.move?.polygon ?? stroke.points;
      const [dx, dy] = stroke.move?.offset ?? [0, 0];
      for (const [x, y] of points) {
        left = Math.min(left, x, x + dx);
        halfHeight = Math.max(halfHeight, Math.abs(y - 0.5), Math.abs(y + dy - 0.5));
      }
    }
    return { length, scale: Math.min(length / (1 - left), 0.5 / halfHeight) };
  }

  const marker = { src: '/book-assets/marker.png' };

  function drawBookmarkSymbol(canvas, bookmark, layout = bookmarkSymbolLayout(bookmark)) {
    const { length, scale } = layout;
    const width = Math.round(200 * length);
    if (canvas.width !== width || canvas.height !== 92) {
      canvas.width = width;
      canvas.height = 92;
    }
    // Anchor ink to the tip. Extending the paper adds room at the other end.
    const placePoint = ([x, y, ...pressure]) => [
      1 + (x - 1) * scale / length,
      0.5 + (y - 0.5) * scale,
      ...pressure
    ];
    const strokes = (bookmark.symbol || []).map(symbolStroke => {
      const stroke = Array.isArray(symbolStroke) ? { points: symbolStroke } : symbolStroke;
      if (stroke.move) {
        const { polygon, offset: [dx, dy] } = stroke.move;
        return { move: { polygon: polygon.map(placePoint), offset: [dx * scale / length, dy * scale] } };
      }
      const width = stroke.width ?? (stroke.erase ? 10 : 5);
      return { ...stroke, points: stroke.points.map(placePoint), color: '#274082', width: width * scale };
    });
    drawInk(canvas, strokes);
    if (marker.mask) {
      const ink = canvas.getContext('2d');
      ink.save();
      ink.globalCompositeOperation = 'destination-in';
      ink.drawImage(marker.mask, 0, 0, canvas.width, canvas.height);
      ink.restore();
    }
  }

  function textMark(text) {
    const mark = document.createElement('p');
    mark.className = 'paper-text';
    mark.textContent = text.value;
    mark.style.left = `${text.x * 100}%`;
    mark.style.top = `${text.y * 100}%`;
    mark.style.setProperty('--text-size', text.size);
    return mark;
  }

  function bookmarkMark(bookmark, sheetId, side) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `page-bookmark bookmark-art bookmark-${bookmark.edge}`;
    button.textContent = bookmark.label;
    button.dataset.bookmark = bookmark.id;
    button.dataset.sheet = sheetId;
    button.dataset.side = side;
    button.dataset.color = bookmarkColor(bookmark);
    button.style.setProperty('--tab-position', `${bookmark.position * 100}%`);
    button.style.setProperty('--bookmark-length', (bookmark.length ?? 100) / 100);
    button.style.setProperty('--bookmark-reveal', `${bookmarkProtrusion(bookmark)}%`);
    if (bookmark.symbol?.length) {
      const canvas = document.createElement('canvas');
      canvas.className = 'bookmark-symbol';
      canvas.setAttribute('aria-hidden', 'true');
      drawBookmarkSymbol(canvas, bookmark);
      button.append(canvas);
    }
    return button;
  }

  function endpaperFaces(book) {
    return [book.endpapers.first, book.endpapers.last].map(sheet => ({ sheet, side: 'front', content: sheet.front }));
  }

  function faces(book) {
    return book.sheets.flatMap(sheet => [
      { sheet, side: 'front', content: sheet.front },
      { sheet, side: 'back', content: sheet.back }
    ]);
  }

  function rightFaceIndex(index) {
    return 2 * Math.floor((index + 1) / 2);
  }

  function openSpread(book, sheetId, side) {
    const turnable = faces(book);
    const [first, last] = endpaperFaces(book);
    const index = turnable.findIndex(face => face.sheet.id === sheetId && face.side === side);
    const rightIndex = sheetId === last.sheet.id ? turnable.length : rightFaceIndex(Math.max(0, index));
    const left = turnable[rightIndex - 1] ?? first;
    const right = turnable[rightIndex] ?? last;
    const selectedSide = left.sheet.id === sheetId && left.side === side ? 'left' : 'right';
    return { left, right, rightIndex, selectedSide, allFaces: [first, ...turnable, last] };
  }

  // Measure inward from every cutout as well as the four canvas edges.
  function fadePaperEdges(pixels, width, height, fade = 26) {
    const distance = new Uint8Array(width * height);
    for (let i = 0; i < distance.length; i++) {
      if (pixels[4 * i + 3] < 128 || i % width === 0 || i < width) continue;
      distance[i] = Math.min(fade, 1 + Math.min(distance[i - 1], distance[i - width]));
    }
    for (let i = distance.length - 1; i >= 0; i--) {
      distance[i] = i % width === width - 1 || i >= distance.length - width ? 0
        : Math.min(distance[i], 1 + Math.min(distance[i + 1], distance[i + width]));
      const t = distance[i] / fade;
      pixels[4 * i + 3] *= t * t * (3 - 2 * t);
    }
  }

  // Distance and depth are fractions of one page. The outer 78% stays flat.
  function spineDepth(distance) {
    const t = Math.max(0, 1 - distance / 0.22);
    return 0.019 * t * t * t;
  }

  function installSpineFilters() {
    if (document.getElementById('spine-left')) return;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
    svg.setAttribute('aria-hidden', 'true');
    // Only the texture is translucent. Source-atop preserves the illustration's alpha.
    svg.innerHTML = `<filter id="paper-grain" primitiveUnits="objectBoundingBox" color-interpolation-filters="sRGB">
      <feImage href="${paper.original.src}" x="-0.1" y="-0.1" width="1.2" height="1.2" preserveAspectRatio="none"/>
      <feComponentTransfer result="grain">
        <feFuncA type="linear" slope="0.16"/>
      </feComponentTransfer>
      <feComposite in="grain" in2="SourceGraphic" operator="atop"/>
    </filter>`;
    const map = document.createElement('canvas');
    map.width = 650;
    map.height = 1;
    const ctx = map.getContext('2d');
    const scale = 0.04;
    for (const side of ['left', 'right']) {
      for (let x = 0; x < map.width; x++) {
        const u = x / (map.width - 1);
        const depth = spineDepth(side === 'left' ? 1 - u : u);
        const green = Math.round(255 * (0.5 - depth / scale));
        ctx.fillStyle = `rgb(128, ${green}, 0)`;
        ctx.fillRect(x, 0, 1, 1);
      }
      const filter = document.createElementNS(ns, 'filter');
      filter.id = 'spine-' + side;
      filter.setAttribute('primitiveUnits', 'objectBoundingBox');
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      filter.innerHTML = `<feImage x="0" y="0" width="1" height="1" preserveAspectRatio="none" result="depth"/>
        <feDisplacementMap in="SourceGraphic" in2="depth" scale="${scale}" xChannelSelector="R" yChannelSelector="G"/>`;
      filter.firstElementChild.setAttribute('href', map.toDataURL());
      svg.append(filter);
    }
    document.body.append(svg);
  }

  async function prepareArtworkMasks() {
    installSpineFilters();
    await Promise.allSettled([...Object.values(paper), marker].map(async design => {
      const image = new Image();
      image.src = design.src;
      await image.decode();
      const canvas = document.createElement('canvas');
      const isMarker = design === marker;
      canvas.width = isMarker ? 200 : 650;
      canvas.height = isMarker ? 92 : 900;
      const context = canvas.getContext('2d');
      // Match the padded marker.png crop in .bookmark-art::before.
      const height = isMarker ? canvas.height * 2.17 : canvas.height;
      context.drawImage(image, 0, (canvas.height - height) * 0.48, canvas.width, height);
      const mask = context.getImageData(0, 0, canvas.width, canvas.height);
      fadePaperEdges(mask.data, canvas.width, canvas.height, isMarker ? 7 : 26);
      context.putImageData(mask, 0, 0);
      if (isMarker) {
        marker.mask = canvas;
        return;
      }
      context.globalCompositeOperation = 'source-in';
      context.fillRect(0, 0, canvas.width, canvas.height);
      design.artworkMask = canvas.toDataURL();
    }));
  }

  function pageHeight(content) {
    if (content?.scrollable !== true) return 900;
    const height = content.height;
    return Number.isFinite(height) ? Math.min(3600, Math.max(900, Math.round(height))) : 1800;
  }

  function renderArtwork(mask, layers, { sheet, side, content }, expanded = false) {
    const design = paper[sheet.design] || paper.original;
    const right = sheet.endpaper ? sheet.endpaper === 'last' : side === 'front';
    const flip = `scale(${right ? -1 : 1}, ${sheet.paperFlipped ? -1 : 1})`;
    const artwork = document.createElement('div');
    artwork.className = 'page-artwork';
    mask.style.mask = `url("${design.artworkMask || design.src}") center / contain no-repeat`;
    // Mirror the paper mask, then undo the reflection for the drawing itself.
    mask.style.transform = flip;
    artwork.style.transform = flip;
    artwork.style.filter = right ? 'url(#spine-right)' : 'url(#spine-left)';
    if (!sheet.endpaper) {
      // The arrow sits at the center of a 44px button on the outer bottom corner.
      const x = 'calc(var(--arrow-inset, clamp(24px, 8%, 44px)) + 22px)';
      const y = 'calc(100% - var(--arrow-bottom, clamp(18px, 5%, 32px)) - 22px)';
      const center = right ? `calc(100% - ${x})` : x;
      artwork.style.maskImage = `radial-gradient(circle at ${center} ${y}, transparent var(--arrow-clear, 30px), black var(--arrow-fade, 52px))`;
    }
    const height = pageHeight(content);
    if (expanded && content?.scrollable === true) {
      mask.style.maskSize = '100% 100%';
      const area = document.createElement('div');
      area.className = 'page-artwork edit-area';
      area.style.cssText = 'height:calc(900 / 650 * 100cqw);overflow:visible';
      area.append(...layers);
      for (const ink of area.querySelectorAll('.paper-ink')) ink.style.height = height / 9 + '%';
      artwork.append(area);
    } else if (content?.scrollable === true) {
      const viewport = document.createElement('div');
      viewport.className = 'page-scroll';
      viewport.style.cssText = 'position:absolute;inset:0;overflow:hidden auto;pointer-events:auto;scrollbar-width:thin;overscroll-behavior:contain';
      viewport.tabIndex = 0;
      viewport.setAttribute('aria-label', 'Scrollable page');
      const area = document.createElement('div');
      area.className = 'page-artwork';
      area.style.cssText = 'position:relative;overflow:visible';
      area.style.height = 90000 / height + '%';
      const track = document.createElement('div');
      track.style.overflow = 'clip';
      track.style.height = height / 9 + '%';
      area.append(...layers);
      for (const ink of area.querySelectorAll('.paper-ink')) ink.style.height = height / 9 + '%';
      track.append(area);
      viewport.append(track);
      artwork.append(viewport);
    } else {
      artwork.append(...layers);
    }
    mask.replaceChildren(artwork);
  }

  function drawPaperArt(image, { sheet, side }) {
    const design = paper[sheet.design] || paper.original;
    image.src = design.src;
    image.style.setProperty('--paper-flip', sheet.paperFlipped ? '-1' : '1');
    image.alt = sheet.endpaper
      ? sheet.title || (sheet.endpaper === 'first' ? 'First page' : 'Last page')
      : `${sheet.title || design.alt}, ${side}`;
  }

  function bookBackdrop() {
    const backdrop = document.createElement('template');
    backdrop.innerHTML = `
      <div class="book-cover" aria-hidden="true"><img src="/book-assets/cover.png" width="1300" height="1000" alt="" draggable="false"></div>
      <div class="paper-stacks" aria-hidden="true">
        <div class="paper-stack paper-stack-left"></div>
        <div class="paper-stack paper-stack-right"></div>
      </div>`;
    for (const [index, stack] of backdrop.content.querySelectorAll('.paper-stack').entries()) {
      for (let layer = 0; layer < 4; layer++) {
        const image = document.createElement('img');
        image.className = 'stack-sheet';
        image.src = paper[(index + layer) % 2 ? 'torn' : 'original'].src;
        image.width = 650;
        image.height = 900;
        image.alt = '';
        image.draggable = false;
        stack.append(image);
      }
    }
    return backdrop.content;
  }

  function setEndpaperBacking(spread, first, last) {
    for (const [side, face] of [['left', first], ['right', last]]) {
      const image = spread.querySelector('.paper-stack-' + side + ' .stack-sheet:last-child');
      const design = !face || face.sheet.design === 'torn' ? 'original' : 'torn';
      const source = paper[design].src;
      if (image.getAttribute('src') !== source) image.src = source;
    }
  }

  function bookmarkInset(edge, width, height, notebook = false) {
    if (edge === 'top' || edge === 'bottom') return height * 0.018;
    return notebook && edge === 'right' ? 0 : width * 0.038;
  }

  function bookmarkSlots(marks, width, height, notebook = false) {
    const groups = new Map();
    for (const mark of marks) {
      const edge = mark.bookmark.edge;
      const group = !notebook && (edge === 'left' || edge === 'right') ? 'outer' : edge;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(mark);
    }

    return Array.from(groups).flatMap(([edge, group]) => {
      const across = edge === 'top' || edge === 'bottom';
      const length = across ? width : height;
      const gap = Math.min((across ? 50 : 25) / length, 0.9 / group.length);
      group.sort((a, b) => a.bookmark.position - b.bookmark.position);
      let nextSlot = gap / 2;
      return group.map((mark, index) => {
        const lastSlot = 1 - gap * (group.length - index - 0.5);
        const slot = Math.min(lastSlot, Math.max(nextSlot, mark.bookmark.position));
        nextSlot = slot + gap;
        return { mark, edge, slot };
      });
    });
  }

  function bookmarkPlacement(edge, slot, width, height, onLeft, notebook = false) {
    const across = edge === 'top' || edge === 'bottom';
    const anchor = edge === 'outer' ? (onLeft ? 'left' : 'right') : edge;
    const inset = bookmarkInset(anchor, width, height, notebook);
    return {
      x: across ? width * (onLeft ? 1 - slot : slot) : anchor === 'left' ? inset : width - inset,
      y: across ? (anchor === 'top' ? inset : height - inset) : height * slot,
      anchor: across ? anchor : 'side',
      fold: anchor === 'left' || (across && onLeft) ? -1 : 1
    };
  }

  function placeBookmark(tab, { x, y, anchor, fold }) {
    tab.dataset.anchor = anchor;
    tab.style.setProperty('--bookmark-x', x + 'px');
    tab.style.setProperty('--bookmark-y', y + 'px');
    tab.style.setProperty('--bookmark-fold', fold);
  }

  window.BookData = { publishedKey, draftKey, paper, arrowArt, newBook, newSheet, faces, endpaperFaces, fetchBook, saveBook, drawInk, textMark, bookmarkMark, bookmarkColor, bookmarkProtrusion, bookmarkSymbolLayout, drawBookmarkSymbol, traceSelection,
    rightFaceIndex, openSpread, facingLayers, spineDepth, drawPaperArt, prepareArtworkMasks, pageHeight, renderArtwork, bookBackdrop, setEndpaperBacking, bookmarkInset, bookmarkSlots,
    bookmarkPlacement, placeBookmark, layers, layerStrokes, storeImage, prepareImages, placeImage, imageMark };
})();
