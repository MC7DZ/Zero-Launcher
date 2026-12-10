// ══════════════════════════════════════════════════════════════════
// DOWNLOAD FILES PANEL (virtualized + dirty-checked)
// ══════════════════════════════════════════════════════════════════

export function createDownloadFilesPanel({
  filesPanel,
  filesTitle,
  filesSubtitle,
  filesSpeed,
  filesCount,
  filesList,
  filesViewport,
  closeFilesBtn,
  cards,
  ROW_STEP = 44,
  ROW_GAP = 6,
  OVERSCAN = 6,
}) {
  let filesWindowCardId = null;
  let refreshFilesRaf = null;

  function isFilesWindowOpen() {
    return !!(filesPanel && filesPanel.classList.contains('dl-files-open'));
  }

  function createFileRowEl(name) {
    const row = document.createElement('div');
    const nameRow = document.createElement('div');
    nameRow.className = 'dl-file-name-row';
    const nameEl = document.createElement('span');
    nameEl.className = 'dl-file-name';
    nameEl.textContent = name;
    const pctEl = document.createElement('span');
    pctEl.className = 'dl-file-pct';
    nameRow.appendChild(nameEl);
    nameRow.appendChild(pctEl);
    const track = document.createElement('div');
    track.className = 'dl-file-track';
    const bar = document.createElement('div');
    bar.className = 'dl-file-bar';
    track.appendChild(bar);
    row.appendChild(nameRow);
    row.appendChild(track);
    filesViewport.appendChild(row);
    return {
      row,
      name: nameEl,
      track,
      bar,
      pct: pctEl,
      lastStatus: null,
      lastPctText: null,
      lastScale: null,
      lastTop: null,
    };
  }

  function renderFilesList(card) {
    if (filesTitle) filesTitle.textContent = card.titleText || 'Files Breakdown';
    if (filesSubtitle) filesSubtitle.textContent = card.refs && card.refs.stage ? card.refs.stage.textContent : 'In Progress';
    if (filesSpeed) filesSpeed.textContent = card.refs && card.refs.speed ? card.refs.speed.textContent : '—';

    const total = card.files.length;
    if (filesCount) filesCount.textContent = `${total} file${total === 1 ? '' : 's'}`;

    if (!total) {
      filesViewport.style.height = '0px';
      if (card.fileRowEls) {
        for (const refs of card.fileRowEls.values()) refs.row.remove();
        card.fileRowEls.clear();
      }
      if (!filesViewport.querySelector('.dl-files-empty')) {
        const empty = document.createElement('div');
        empty.className = 'dl-files-empty';
        empty.textContent = 'No file breakdown available for this download.';
        filesViewport.appendChild(empty);
      }
      return;
    }

    const emptyEl = filesViewport.querySelector('.dl-files-empty');
    if (emptyEl) emptyEl.remove();

    const totalHeight = Math.max(0, total * ROW_STEP - ROW_GAP);
    filesViewport.style.height = `${totalHeight}px`;

    const viewportHeight = filesList.clientHeight || 400;
    const maxScroll = Math.max(0, totalHeight - viewportHeight);
    if (filesList.scrollTop > maxScroll) filesList.scrollTop = maxScroll;

    const scrollTop = filesList.scrollTop;
    const firstIndex = Math.max(0, Math.floor(scrollTop / ROW_STEP) - OVERSCAN);
    const lastIndex = Math.min(total - 1, Math.ceil((scrollTop + viewportHeight) / ROW_STEP) + OVERSCAN);

    if (!card.fileRowEls) card.fileRowEls = new Map();
    const wantedNames = new Set();

    for (let i = firstIndex; i <= lastIndex; i++) {
      const f = card.files[total - 1 - i];
      wantedNames.add(f.name);
      let refs = card.fileRowEls.get(f.name);
      if (!refs) {
        refs = createFileRowEl(f.name);
        card.fileRowEls.set(f.name, refs);
      }

      const topPx = i * ROW_STEP;
      if (refs.lastTop !== topPx) {
        refs.row.style.top = `${topPx}px`;
        refs.lastTop = topPx;
      }

      const known = typeof f.percent === 'number';
      const isIndet = f.status === 'downloading' && !known;
      const statusKey = `${f.status}|${isIndet ? 1 : 0}`;
      if (refs.lastStatus !== statusKey) {
        refs.row.className = `dl-file-row dl-file-${f.status}${isIndet ? ' dl-file-indeterminate' : ''}`;
        refs.lastStatus = statusKey;
      }

      let scale = 0;
      let pctText = '—';
      if (f.status === 'completed') {
        scale = 1;
        pctText = '100%';
      } else if (f.status === 'failed') {
        scale = 0;
        pctText = 'Failed';
      } else if (f.status === 'downloading' && known) {
        const p = Math.max(0, Math.min(100, f.percent));
        scale = p / 100;
        pctText = `${Math.round(p)}%`;
      }

      if (refs.lastScale !== scale) {
        refs.bar.style.transform = `scaleX(${scale})`;
        refs.lastScale = scale;
      }
      if (refs.lastPctText !== pctText) {
        refs.pct.textContent = pctText;
        refs.lastPctText = pctText;
      }
    }

    for (const [name, refs] of card.fileRowEls.entries()) {
      if (!wantedNames.has(name)) {
        refs.row.remove();
        card.fileRowEls.delete(name);
      }
    }
  }

  function openFilesWindow(card) {
    if (!filesPanel) return;
    filesWindowCardId = card.id;
    if (filesViewport) {
      filesViewport.innerHTML = '';
      card.fileRowEls = new Map();
    }
    if (filesList) filesList.scrollTop = 0;
    renderFilesList(card);
    filesPanel.classList.remove('hidden');
    void filesPanel.offsetWidth;
    filesPanel.classList.add('dl-files-open');
  }

  function closeFilesWindow() {
    if (!filesPanel) return;
    filesWindowCardId = null;
    if (refreshFilesRaf) {
      cancelAnimationFrame(refreshFilesRaf);
      refreshFilesRaf = null;
    }
    filesPanel.classList.remove('dl-files-open');
    setTimeout(() => {
      if (!isFilesWindowOpen()) {
        filesPanel.classList.add('hidden');
      }
    }, 220);
  }

  function refreshFilesWindowIfOpen(id) {
    if (filesWindowCardId !== id || !isFilesWindowOpen()) return;
    if (refreshFilesRaf) return;
    refreshFilesRaf = requestAnimationFrame(() => {
      refreshFilesRaf = null;
      if (filesWindowCardId !== id || !isFilesWindowOpen()) return;
      const card = cards.get(id);
      if (card) renderFilesList(card);
    });
  }

  if (closeFilesBtn) closeFilesBtn.addEventListener('click', closeFilesWindow);
  if (filesList) {
    let scrollRaf = null;
    filesList.addEventListener('scroll', () => {
      if (scrollRaf || !filesWindowCardId) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = null;
        const card = cards.get(filesWindowCardId);
        if (card) renderFilesList(card);
      });
    }, { passive: true });
  }

  function getFileMap(card) {
    if (!card.fileByName) card.fileByName = new Map();
    return card.fileByName;
  }

  function upsertFile(card, name, status, percent) {
    const map = getFileMap(card);
    let entry = map.get(name);
    if (entry) {
      entry.status = status;
      if (percent !== undefined) entry.percent = percent;
    } else {
      entry = { name, status, percent: percent !== undefined ? percent : null };
      card.files.push(entry);
      map.set(name, entry);
    }
    return entry;
  }

  function fileStart(id, name) {
    const card = cards.get(id);
    if (!card || !name) return;
    upsertFile(card, name, 'downloading', null);
    refreshFilesWindowIfOpen(id);
  }

  function fileProgress(id, name, percent) {
    const card = cards.get(id);
    if (!card || !name || typeof percent !== 'number') return;
    const entry = getFileMap(card).get(name);
    if (entry && entry.status === 'downloading') entry.percent = percent;
    refreshFilesWindowIfOpen(id);
  }

  function fileDone(id, name, success) {
    const card = cards.get(id);
    if (!card || !name) return;
    upsertFile(card, name, success ? 'completed' : 'failed');
    refreshFilesWindowIfOpen(id);
  }

  return {
    openFilesWindow,
    closeFilesWindow,
    refreshFilesWindowIfOpen,
    renderFilesList,
    fileStart,
    fileProgress,
    fileDone,
  };
}
