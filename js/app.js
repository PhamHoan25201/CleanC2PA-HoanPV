import { inspectImageMetadata, stripImageMetadata } from './c2pa-stripper.js';
import { createZip } from './zip-writer.js';

const SUPPORTED_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);

const state = {
  items: [], // { id, file, relativePath, thumbUrl, status, info, cleanedBytes, cleanedResult }
  mode: 'ai-only',
  filter: 'all',
  isProcessing: false
};

let nextId = 1;
let modalBlobUrl = null;

// DOM elements
const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const folderInput = document.getElementById('folderInput');
const btnSelectFiles = document.getElementById('btnSelectFiles');
const btnSelectFolder = document.getElementById('btnSelectFolder');
const workspace = document.getElementById('workspace');
const fileListEl = document.getElementById('fileList');

const statTotal = document.getElementById('statTotal');
const statDetected = document.getElementById('statDetected');
const statCleaned = document.getElementById('statCleaned');
const statSaved = document.getElementById('statSaved');

const countAll = document.getElementById('countAll');
const countAi = document.getElementById('countAi');
const countCleaned = document.getElementById('countCleaned');
const countClean = document.getElementById('countClean');

const btnCleanAll = document.getElementById('btnCleanAll');
const btnCleanAllText = document.getElementById('btnCleanAllText');
const btnDownloadZip = document.getElementById('btnDownloadZip');
const btnClearList = document.getElementById('btnClearList');

const progressWrap = document.getElementById('progressWrap');
const progressLabel = document.getElementById('progressLabel');
const progressPercent = document.getElementById('progressPercent');
const progressFill = document.getElementById('progressFill');

const modalOverlay = document.getElementById('modalOverlay');
const modalTitle = document.getElementById('modalTitle');
const modalPath = document.getElementById('modalPath');
const modalBody = document.getElementById('modalBody');
const btnCloseModal = document.getElementById('btnCloseModal');

// Helpers
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getExt(filename) {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : '';
}

function isSupportedImageFile(file) {
  if (!file || file.name.startsWith('.')) return false;
  if (file.type === 'image/jpeg' || file.type === 'image/png' || file.type === 'image/webp') {
    return true;
  }
  return SUPPORTED_EXTS.has(getExt(file.name));
}

function getMimeType(format, fallback) {
  if (format === 'jpeg') return 'image/jpeg';
  if (format === 'png') return 'image/png';
  if (format === 'webp') return 'image/webp';
  return fallback || 'application/octet-stream';
}

function nextFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function isIOS() {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

// Recursive folder reading for Drag & Drop
function readDirectoryEntries(dirReader) {
  return new Promise((resolve, reject) => {
    const all = [];
    function readBatch() {
      dirReader.readEntries((entries) => {
        if (!entries.length) {
          resolve(all);
        } else {
          all.push(...entries);
          readBatch();
        }
      }, reject);
    }
    readBatch();
  });
}

async function traverseEntry(entry, prefix = '') {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => {
          resolve([{ file, relativePath: prefix ? `${prefix}/${file.name}` : file.name }]);
        },
        () => resolve([])
      );
    });
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const entries = await readDirectoryEntries(reader);
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const results = [];
    for (const child of entries) {
      const childFiles = await traverseEntry(child, nextPrefix);
      results.push(...childFiles);
    }
    return results;
  }
  return [];
}

async function ingestFiles(fileEntries) {
  const valid = fileEntries.filter(({ file }) => isSupportedImageFile(file));
  if (!valid.length) return;

  workspace.classList.remove('hidden');
  showProgress(true, `Đang quét metadata (0/${valid.length})...`, 0);

  for (let i = 0; i < valid.length; i++) {
    const { file, relativePath } = valid[i];
    const buffer = await file.arrayBuffer();
    const info = inspectImageMetadata(buffer);
    const thumbUrl = URL.createObjectURL(file);

    state.items.push({
      id: nextId++,
      file,
      relativePath: relativePath || file.webkitRelativePath || file.name,
      thumbUrl,
      status: info.unsupported ? 'unsupported' : (info.hasAiTags || info.hasC2pa ? 'ai-detected' : 'clean'),
      info,
      cleanedBytes: null,
      cleanedResult: null
    });

    const pct = Math.round(((i + 1) / valid.length) * 100);
    showProgress(true, `Đang quét metadata (${i + 1}/${valid.length})...`, pct);
    if (i % 10 === 9) await nextFrame();
  }

  showProgress(false);
  render();
}

function showProgress(visible, label = '', percent = 0) {
  if (!visible) {
    progressWrap.classList.add('hidden');
    return;
  }
  progressWrap.classList.remove('hidden');
  progressLabel.textContent = label;
  progressPercent.textContent = `${percent}%`;
  progressFill.style.width = `${percent}%`;
}

async function cleanItems(targetItems) {
  if (state.isProcessing || !targetItems.length) return;
  state.isProcessing = true;
  updateButtons();

  showProgress(true, `Đang xóa metadata (0/${targetItems.length})...`, 0);

  for (let i = 0; i < targetItems.length; i++) {
    const item = targetItems[i];
    if (item.info.unsupported) continue;

    const buffer = await item.file.arrayBuffer();
    const res = stripImageMetadata(buffer, state.mode);
    item.cleanedBytes = res.output;
    item.cleanedResult = res;
    item.status = 'cleaned';

    const pct = Math.round(((i + 1) / targetItems.length) * 100);
    showProgress(true, `Đang xóa metadata (${i + 1}/${targetItems.length})...`, pct);
    if (i % 6 === 5) await nextFrame();
  }

  state.isProcessing = false;
  showProgress(false);
  render();
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function openIosSaveModal(blob, filename) {
  if (modalBlobUrl) {
    URL.revokeObjectURL(modalBlobUrl);
    modalBlobUrl = null;
  }
  modalBlobUrl = URL.createObjectURL(blob);
  modalTitle.textContent = 'Lưu ảnh trên iPhone';
  modalPath.textContent = filename;
  modalBody.innerHTML = `
    <div class="detail-box">
      <span>Hướng dẫn nhanh</span>
      <strong>Nhấn giữ vào ảnh bên dưới rồi chọn "Lưu vào Ảnh" (Save to Photos), hoặc bấm nút tải trực tiếp.</strong>
    </div>
    <div style="text-align:center;">
      <img src="${modalBlobUrl}" alt="${escapeHtml(filename)}" style="max-width:100%;max-height:55vh;border-radius:10px;border:1px solid var(--border);object-fit:contain;" />
    </div>
    <div style="display:flex;justify-content:center;gap:10px;">
      <a href="${modalBlobUrl}" download="${escapeHtml(filename)}" class="btn btn-success" style="text-decoration:none;">Tải file về Tệp</a>
    </div>
  `;
  modalOverlay.classList.remove('hidden');
}

async function saveFile(blob, filename, { allowPreviewFallback = false } = {}) {
  if (isIOS()) {
    if (typeof navigator.share === 'function' && typeof File === 'function') {
      const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: filename });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
    }
    if (allowPreviewFallback) {
      openIosSaveModal(blob, filename);
      return;
    }
  }
  downloadBlob(blob, filename);
}

function downloadSingleItem(item) {
  if (!item.cleanedBytes) return;
  const mime = getMimeType(item.info.format, item.file.type);
  const blob = new Blob([item.cleanedBytes], { type: mime });
  saveFile(blob, item.file.name, { allowPreviewFallback: true });
}

async function downloadAllAsZip() {
  const ready = state.items.filter((it) => it.cleanedBytes);
  if (!ready.length) return;

  btnDownloadZip.disabled = true;
  try {
    const entries = ready.map((it) => ({
      name: it.relativePath,
      data: it.cleanedBytes
    }));

    // Build ZIP synchronously to preserve user gesture on iOS Safari
    const zipBytes = createZip(entries);
    const blob = new Blob([zipBytes], { type: 'application/zip' });
    const stamp = new Date().toISOString().slice(0, 10);
    await saveFile(blob, `CleanC2PA_${stamp}.zip`);
  } finally {
    showProgress(false);
    updateButtons();
  }
}

function clearAll() {
  for (const item of state.items) {
    URL.revokeObjectURL(item.thumbUrl);
  }
  state.items = [];
  state.filter = 'all';
  workspace.classList.add('hidden');
  fileInput.value = '';
  folderInput.value = '';
  render();
}

function updateStats() {
  const total = state.items.length;
  const detected = state.items.filter((i) => i.info.hasC2pa || i.info.hasAiTags).length;
  const cleaned = state.items.filter((i) => i.status === 'cleaned').length;
  const cleanOnly = state.items.filter((i) => !i.info.hasC2pa && !i.info.hasAiTags && !i.info.unsupported).length;
  const bytesSaved = state.items.reduce((sum, i) => sum + (i.cleanedResult ? i.cleanedResult.bytesRemoved : 0), 0);

  statTotal.textContent = total;
  statDetected.textContent = detected;
  statCleaned.textContent = cleaned;
  statSaved.textContent = formatBytes(bytesSaved);

  countAll.textContent = total;
  countAi.textContent = detected;
  countCleaned.textContent = cleaned;
  countClean.textContent = cleanOnly;
}

function updateButtons() {
  const supportedCount = state.items.filter((i) => !i.info.unsupported).length;
  const cleanedCount = state.items.filter((i) => Boolean(i.cleanedBytes)).length;

  btnCleanAll.disabled = state.isProcessing || supportedCount === 0;
  btnCleanAllText.textContent =
    state.mode === 'ai-only'
      ? `Xóa Metadata AI (${supportedCount} ảnh)`
      : `Xóa toàn bộ Metadata (${supportedCount} ảnh)`;

  btnDownloadZip.disabled = state.isProcessing || cleanedCount === 0;
  btnClearList.disabled = state.isProcessing;
}

function getFilteredItems() {
  if (state.filter === 'ai') {
    return state.items.filter((i) => i.info.hasC2pa || i.info.hasAiTags);
  }
  if (state.filter === 'cleaned') {
    return state.items.filter((i) => i.status === 'cleaned');
  }
  if (state.filter === 'clean') {
    return state.items.filter((i) => !i.info.hasC2pa && !i.info.hasAiTags && !i.info.unsupported);
  }
  return state.items;
}

function render() {
  updateStats();
  updateButtons();

  // Update active tab styling
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.filter === state.filter);
  });

  const visible = getFilteredItems();
  if (!visible.length) {
    fileListEl.innerHTML = `<div class="empty-state">Không có ảnh nào trong mục này.</div>`;
    return;
  }

  fileListEl.innerHTML = visible
    .map((item) => {
      const isCleaned = item.status === 'cleaned';
      const hasAi = item.info.hasC2pa || item.info.hasAiTags;
      const rowClass = isCleaned ? 'is-cleaned' : hasAi ? 'has-ai' : '';

      const chips = [];
      chips.push(`<span class="chip">${escapeHtml(item.info.format.toUpperCase())}</span>`);

      if (isCleaned) {
        const saved = item.cleanedResult?.bytesRemoved || 0;
        chips.push(`<span class="chip chip-success">Đã xóa sạch${saved > 0 ? ` (-${formatBytes(saved)})` : ''}</span>`);
      } else if (item.info.hasC2pa) {
        chips.push(`<span class="chip chip-danger">Phát hiện C2PA</span>`);
      } else if (item.info.hasAiTags) {
        chips.push(`<span class="chip chip-warn">Phát hiện nhãn AI</span>`);
      } else if (item.info.unsupported) {
        chips.push(`<span class="chip">Không hỗ trợ</span>`);
      } else {
        chips.push(`<span class="chip chip-success">Không thấy nhãn AI</span>`);
      }

      if (item.info.hasExif) {
        const exifKept = !isCleaned || state.mode === 'ai-only';
        chips.push(`<span class="chip">${exifKept ? 'EXIF' : 'EXIF (đã xóa)'}</span>`);
      }
      if (item.info.hasIcc) {
        chips.push(`<span class="chip">ICC Color</span>`);
      }

      const sizeText = isCleaned
        ? `${formatBytes(item.info.originalSize)} → ${formatBytes(item.cleanedResult.cleanedSize)}`
        : formatBytes(item.info.originalSize);
      chips.push(`<span class="chip chip-size">${sizeText}</span>`);

      const folderLabel = item.relativePath.includes('/')
        ? `<div class="file-path">${escapeHtml(item.relativePath)}</div>`
        : '';

      return `
        <div class="file-row ${rowClass}" data-id="${item.id}">
          <img class="thumb" src="${item.thumbUrl}" alt="" loading="lazy" />
          <div class="file-meta">
            <div class="file-title-line">
              <span class="file-name" title="${escapeHtml(item.relativePath)}">${escapeHtml(item.file.name)}</span>
            </div>
            ${folderLabel}
            <div class="chips">${chips.join('')}</div>
          </div>
          <div class="file-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-action="inspect" data-id="${item.id}">Chi tiết</button>
            ${
              isCleaned
                ? `<button type="button" class="btn btn-success btn-sm" data-action="download" data-id="${item.id}">Tải ảnh</button>`
                : `<button type="button" class="btn btn-secondary btn-sm" data-action="clean-one" data-id="${item.id}" ${item.info.unsupported ? 'disabled' : ''}>Xóa ngay</button>`
            }
          </div>
        </div>
      `;
    })
    .join('');
}

function openInspectModal(item) {
  modalTitle.textContent = item.file.name;
  modalPath.textContent = item.relativePath;

  const res = item.cleanedResult;
  const findings = item.info.findings || [];

  const findingsHtml = findings.length
    ? `<div class="finding-list">
        ${findings
          .map(
            (f) => `
          <div class="finding-item">
            <div class="finding-item-head">
              <span>${escapeHtml(f.segment)}</span>
              <span>${formatBytes(f.bytes)}</span>
            </div>
            <div class="finding-reasons">${f.reasons.map(escapeHtml).join(' • ')}</div>
          </div>
        `
          )
          .join('')}
      </div>`
    : `<div class="detail-box"><strong>Không tìm thấy khối C2PA hoặc thẻ gắn nhãn AI trong file này.</strong></div>`;

  const removedHtml = res
    ? `
      <div class="detail-box">
        <span>Trạng thái sau xử lý (${state.mode === 'ai-only' ? 'Chỉ xóa AI & C2PA' : 'Xóa toàn bộ'})</span>
        <strong>Đã gỡ ${res.removedSegments.length} phân đoạn (${formatBytes(res.bytesRemoved)}) — Pixel ảnh giữ nguyên 100%</strong>
      </div>
    `
    : '';

  modalBody.innerHTML = `
    <div class="detail-grid">
      <div class="detail-box">
        <span>Định dạng</span>
        <strong>${escapeHtml(item.info.format.toUpperCase())}</strong>
      </div>
      <div class="detail-box">
        <span>Dung lượng</span>
        <strong>${formatBytes(item.info.originalSize)}${res ? ` → ${formatBytes(res.cleanedSize)}` : ''}</strong>
      </div>
      <div class="detail-box">
        <span>EXIF máy ảnh</span>
        <strong>${item.info.hasExif ? 'Có' : 'Không có'}</strong>
      </div>
      <div class="detail-box">
        <span>ICC Color Profile</span>
        <strong>${item.info.hasIcc ? 'Có (Luôn giữ nguyên)' : 'Không có'}</strong>
      </div>
    </div>
    ${removedHtml}
    <div>
      <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:8px;">Các dấu vết C2PA / AI phát hiện được:</p>
      ${findingsHtml}
    </div>
  `;

  modalOverlay.classList.remove('hidden');
}

function closeModal() {
  modalOverlay.classList.add('hidden');
  if (modalBlobUrl) {
    URL.revokeObjectURL(modalBlobUrl);
    modalBlobUrl = null;
  }
}

// Event Listeners
btnSelectFiles.addEventListener('click', () => fileInput.click());
btnSelectFolder.addEventListener('click', () => folderInput.click());

fileInput.addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []).map((file) => ({
    file,
    relativePath: file.name
  }));
  try {
    await ingestFiles(files);
  } finally {
    fileInput.value = '';
  }
});

folderInput.addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []).map((file) => ({
    file,
    relativePath: file.webkitRelativePath || file.name
  }));
  try {
    await ingestFiles(files);
  } finally {
    folderInput.value = '';
  }
});

// Drag & drop (supports both files and folders)
['dragenter', 'dragover'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
});

['dragleave', 'drop'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
  });
});

dropzone.addEventListener('drop', async (e) => {
  const items = Array.from(e.dataTransfer?.items || []);
  const collected = [];

  if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
    for (const item of items) {
      const entry = item.webkitGetAsEntry();
      if (entry) {
        const files = await traverseEntry(entry, '');
        collected.push(...files);
      }
    }
  } else {
    for (const file of Array.from(e.dataTransfer?.files || [])) {
      collected.push({ file, relativePath: file.name });
    }
  }

  await ingestFiles(collected);
});

// Mode switching
document.querySelectorAll('.mode-card').forEach((card) => {
  card.addEventListener('click', () => {
    const newMode = card.dataset.mode;
    if (newMode === state.mode) return;
    state.mode = newMode;

    document.querySelectorAll('.mode-card').forEach((c) => {
      const active = c.dataset.mode === newMode;
      c.classList.toggle('active', active);
      c.querySelector('input').checked = active;
    });

    // Reset cleaned status so user can re-run with new mode if desired
    for (const item of state.items) {
      if (item.status === 'cleaned') {
        item.cleanedBytes = null;
        item.cleanedResult = null;
        item.status = item.info.hasC2pa || item.info.hasAiTags ? 'ai-detected' : 'clean';
      }
    }
    render();
  });
});

// Filter tabs
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.filter = tab.dataset.filter;
    render();
  });
});

// Toolbar actions
btnCleanAll.addEventListener('click', () => {
  const targets = state.items.filter((i) => !i.info.unsupported);
  cleanItems(targets);
});

btnDownloadZip.addEventListener('click', downloadAllAsZip);
btnClearList.addEventListener('click', clearAll);

// Per-row actions (event delegation)
fileListEl.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const item = state.items.find((i) => i.id === id);
  if (!item) return;

  const action = btn.dataset.action;
  if (action === 'inspect') openInspectModal(item);
  if (action === 'clean-one') cleanItems([item]);
  if (action === 'download') downloadSingleItem(item);
});

// Modal close
btnCloseModal.addEventListener('click', closeModal);
modalOverlay.addEventListener('click', (e) => {
  if (e.target === modalOverlay) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});
