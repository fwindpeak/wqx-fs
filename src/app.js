/**
 * WQX Studio — 文曲星镜像文件系统工作台交互控制器（零外部依赖）
 */
import WqxGbk from './gbk-codec.js';
import WqxNand from './wqx-nand.js';
import WqxArchive from './wqx-archive.js';
import WqxFs from './wqx-fs.js';
import WqxCcg from './wqx-ccg.js';

const state = {
    norBytes: null,
    norName: '',
    nandBytes: null,
    nandName: '',
    nand0Bytes: null,
    nand0Name: '',
    sourceArchiveName: '',
    sourceArchiveType: null, // 'zip' | 'lavadevice' | null
    archiveNorEntryPath: '',
    archiveNandEntryPath: '',
    archiveNand0EntryPath: '',
    extraArchiveEntries: [],

    fs: null,
    dirStack: [{ id: 0, name: '/' }],
    viewMode: 'list', // 'list' | 'grid'
    sortMode: 'raw', // 'raw' | 'name-asc' | 'name-desc' | 'size-desc'
    dirsFirst: true,
    searchQuery: '',
    checkedIds: new Set(),

    draggedInodeId: null,
    vizExpanded: true,
    vizRankMode: 'dirs', // 'dirs' | 'files'
    lastStorageReport: null,
    blockMapGeom: null,

    selectedEntry: null,
    selectedBytes: null,
    inspectorView: 'hex', // 'hex' | 'gbk' | 'edit'

    ccgFont: null,
    convNandBytes: null,
    convNandName: '',
    convDatBytes: null,
    convDatName: '',
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg, isErr = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = isErr ? 'toast err' : 'toast';
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  function downloadBlob(bytes, filename, mime = 'application/octet-stream') {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function downloadMultiple(items) {
    items.forEach((item, idx) => {
      setTimeout(() => downloadBlob(item.bytes, item.name, item.mime), idx * 220);
    });
  }

  async function readFileBytesMaybeGzip(file) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (file.name.toLowerCase().endsWith('.gz') || WqxArchive.isGzipBuffer(bytes)) {
      return WqxArchive.gunzip(bytes);
    }
    return bytes;
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatHexDump(bytes, maxLen = 8192) {
    const limit = Math.min(bytes.length, maxLen);
    const lines = [];
    for (let off = 0; off < limit; off += 16) {
      const hex = [];
      let ascii = '';
      for (let i = 0; i < 16; i++) {
        if (off + i < limit) {
          const b = bytes[off + i];
          hex.push(b.toString(16).padStart(2, '0'));
          ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
        } else {
          hex.push('  ');
          ascii += ' ';
        }
      }
      lines.push(`${off.toString(16).padStart(6, '0')}  ${hex.slice(0, 8).join(' ')}  ${hex.slice(8).join(' ')}  |${ascii}|`);
    }
    if (bytes.length > maxLen) {
      lines.push(`\n... 仅显示前 ${maxLen} 字节（完整大小 ${bytes.length.toLocaleString()} 字节，点击右上角导出完整文件）`);
    }
    return lines.join('\n');
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  function getFileExt(name) {
    const idx = name.lastIndexOf('.');
    if (idx <= 0 || idx === name.length - 1) return '';
    return name.slice(idx + 1).slice(0, 4).toUpperCase();
  }

  function setActiveSortButton(mode) {
    state.sortMode = mode;
    document.querySelectorAll('.sort-mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sort === mode);
    });
  }

  function refreshAllViews() {
    renderFirmwareBar();
    renderStorageViz();
    renderDirectory();
    renderInspector();
  }

  // ==================== Navigation Tabs ====================
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-tab').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      $(`panel-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // ==================== Firmware Import & Mount ====================
  function updateSlotCards() {
    const norCard = $('slot-nor');
    const nandCard = $('slot-nand');
    const nand0Card = $('slot-nand0');

    if (state.norBytes) {
      norCard.classList.add('filled');
      $('label-nor').textContent = `${state.norName} (${formatSize(state.norBytes.length)})`;
    } else {
      norCard.classList.remove('filled');
      $('label-nor').textContent = '未选择 NOR 镜像';
    }

    if (state.nandBytes) {
      nandCard.classList.add('filled');
      $('label-nand').textContent = `${state.nandName} (${formatSize(state.nandBytes.length)})`;
    } else {
      nandCard.classList.remove('filled');
      $('label-nand').textContent = '未选择 NAND 镜像';
    }

    if (state.nand0Bytes) {
      nand0Card.classList.add('filled');
      $('label-nand0').textContent = `${state.nand0Name} (${formatSize(state.nand0Bytes.length)})`;
    } else {
      nand0Card.classList.remove('filled');
      $('label-nand0').textContent = '未提供时导出自动合成';
    }
  }

  function tryMount() {
    updateSlotCards();
    if (!state.norBytes || !state.nandBytes) return;
    try {
      state.fs = new WqxFs.WqxFileSystem(state.norBytes, state.nandBytes, { nand0: state.nand0Bytes });
      state.dirStack = [{ id: 0, name: '/' }];
      state.checkedIds.clear();
      state.selectedEntry = null;
      state.selectedBytes = null;
      state.searchQuery = '';
      $('fs-search').value = '';
      $('export-nor-format').value = 'auto';

      $('fs-empty').classList.add('hidden');
      $('fs-loaded').classList.remove('hidden');

      const hasCcg = !!state.fs.findByPath('/sysdir/CCG.BIN');
      $('btn-load-ccg').classList.toggle('hidden', !hasCcg);
      $('btn-export-zip-label').textContent = state.sourceArchiveType === 'lavadevice' ? '打包导出 .lavadevice' : '打包导出 .zip';

      refreshAllViews();
      showToast(`已挂载 ${state.fs.signature}（${state.fs.norFormatLabel}，${state.fs.inodes.size} 个活跃 Inode）`);
    } catch (err) {
      state.fs = null;
      showToast(`挂载失败：${err.message}`, true);
    }
  }

  async function handleIncomingFirmwareFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    try {
      const loaded = await Promise.all(
        files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))
      );
      const bundle = await WqxArchive.parseFirmwareBundle(loaded);

      if (bundle.sourceArchiveType) {
        state.sourceArchiveName = bundle.sourceArchiveName;
        state.sourceArchiveType = bundle.sourceArchiveType;
        state.archiveNorEntryPath = bundle.archiveNorEntryPath;
        state.archiveNandEntryPath = bundle.archiveNandEntryPath;
        state.archiveNand0EntryPath = bundle.archiveNand0EntryPath;
        state.extraArchiveEntries = bundle.extraArchiveEntries;
      }

      if (bundle.norBytes) {
        state.norBytes = bundle.norBytes;
        state.norName = bundle.norName;
      }
      if (bundle.nandBytes) {
        state.nandBytes = bundle.nandBytes;
        state.nandName = bundle.nandName;
      }
      if (bundle.nand0Bytes) {
        state.nand0Bytes = bundle.nand0Bytes;
        state.nand0Name = bundle.nand0Name;
      }

      updateSlotCards();
      if (state.norBytes && state.nandBytes) {
        tryMount();
      } else {
        const missing = !state.norBytes ? '.nor' : '.nand';
        showToast(`已加载部分固件，请继续补充 ${missing} 文件`);
      }
      if (bundle.warnings.length > 0 && !state.fs) {
        showToast(bundle.warnings[0], true);
      }
    } catch (err) {
      showToast(`固件解析失败：${err.message}`, true);
    }
  }

  const dropzone = $('firmware-dropzone');
  const bundleInput = $('input-bundle');

  dropzone.addEventListener('click', () => bundleInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      bundleInput.click();
    }
  });
  bundleInput.addEventListener('change', (e) => {
    handleIncomingFirmwareFiles(e.target.files);
    e.target.value = '';
  });

  ['dragenter', 'dragover'].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragging');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragging');
    });
  });
  dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files) {
      handleIncomingFirmwareFiles(e.dataTransfer.files);
    }
  });

  $('input-nor').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      state.norBytes = await readFileBytesMaybeGzip(file);
      state.norName = file.name.replace(/\.gz$/i, '');
      tryMount();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('input-nand').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      state.nandBytes = await readFileBytesMaybeGzip(file);
      state.nandName = file.name.replace(/\.gz$/i, '');
      tryMount();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('input-nand0').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      state.nand0Bytes = await readFileBytesMaybeGzip(file);
      state.nand0Name = file.name.replace(/\.gz$/i, '');
      updateSlotCards();
      if (state.fs) {
        state.fs.nand0 = new Uint8Array(state.nand0Bytes);
        renderFirmwareBar();
      }
      showToast(`已加载引导块 ${state.nand0Name}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('btn-unmount').addEventListener('click', () => {
    if (state.fs && state.fs.dirty && !confirm('当前镜像有尚未导出的修改，确定更换固件吗？')) return;
    state.norBytes = null;
    state.norName = '';
    state.nandBytes = null;
    state.nandName = '';
    state.nand0Bytes = null;
    state.nand0Name = '';
    state.sourceArchiveName = '';
    state.sourceArchiveType = null;
    state.extraArchiveEntries = [];
    state.fs = null;
    state.checkedIds.clear();
    state.selectedEntry = null;
    state.selectedBytes = null;
    state.lastStorageReport = null;
    $('fs-loaded').classList.add('hidden');
    $('fs-empty').classList.remove('hidden');
    updateSlotCards();
  });

  // ==================== Firmware Bar & Multi-Export ====================
  function renderFirmwareBar() {
    if (!state.fs) return;
    const s = state.fs.getStats();
    $('fw-sig').textContent = s.signature;
    $('fw-format-badge').textContent = `${s.norFormat.toUpperCase()} · ${s.nandLayout.toUpperCase()}`;
    const dirtyEl = $('fw-dirty-badge');
    dirtyEl.textContent = s.dirty ? '有未导出修改' : '已同步';
    dirtyEl.className = s.dirty ? 'pill pill-dirty' : 'pill pill-clean';

    $('fw-submeta').textContent =
      `NOR ${s.norSize / 1024}KB (${s.sectorSize / 1024}KB扇区) · ` +
      `可用 ${formatSize(s.userFreeBytes)} (${s.userFreeBlocks}/${s.userTotalBlocks}块) · ` +
      `Inode ${s.activeInodes} (${s.dirCount}目录/${s.fileCount}文件)`;
  }

  function getSelectedExportNorFormat() {
    const val = $('export-nor-format').value;
    return val === 'auto' ? state.fs.norFormat : val;
  }

  function getExportedNorAndNand() {
    const norFmt = getSelectedExportNorFormat();
    const norOut = state.fs.exportNor(norFmt);
    const nandOut = state.fs.exportNand(state.fs.nandLayout);
    const norFileName = state.norName || 'modified.nor';
    const nandFileName = state.nandName || 'modified.nand';
    return { norOut, nandOut, norFileName, nandFileName, norFmt };
  }

  $('btn-export-nor').addEventListener('click', () => {
    if (!state.fs) return;
    const { norOut, norFileName, norFmt } = getExportedNorAndNand();
    downloadBlob(norOut, norFileName);
    showToast(`已导出 ${norFileName}（${norFmt}）`);
  });

  $('btn-export-nand').addEventListener('click', () => {
    if (!state.fs) return;
    const { nandOut, nandFileName } = getExportedNorAndNand();
    downloadBlob(nandOut, nandFileName);
    showToast(`已导出 ${nandFileName}`);
  });

  $('btn-export-both').addEventListener('click', () => {
    if (!state.fs) return;
    const { norOut, nandOut, norFileName, nandFileName, norFmt } = getExportedNorAndNand();
    const list = [
      { name: norFileName, bytes: norOut },
      { name: nandFileName, bytes: nandOut },
    ];
    if (state.nand0Bytes && state.fs.nandLayout !== 'full_chip') {
      list.push({ name: state.nand0Name || norFileName.replace(/\.nor$/i, '.nand0'), bytes: state.fs.getNand0OrSynthesize() });
    }
    downloadMultiple(list);
    showToast(`已触发批量导出 ${list.length} 个固件文件（NOR: ${norFmt}）`);
  });

  $('btn-export-zip').addEventListener('click', async () => {
    if (!state.fs) return;
    try {
      const { norOut, nandOut, norFileName, nandFileName } = getExportedNorAndNand();
      const entries = [];
      const isLava = state.sourceArchiveType === 'lavadevice';

      entries.push({ name: state.archiveNorEntryPath || norFileName, bytes: norOut });
      entries.push({ name: state.archiveNandEntryPath || nandFileName, bytes: nandOut });
      if (state.fs.nandLayout !== 'full_chip') {
        const nand0Out = state.fs.getNand0OrSynthesize();
        if (nand0Out && (state.nand0Bytes || state.archiveNand0EntryPath)) {
          entries.push({
            name: state.archiveNand0EntryPath || state.nand0Name || norFileName.replace(/\.nor$/i, '.nand0'),
            bytes: nand0Out,
          });
        }
      }
      for (const extra of state.extraArchiveEntries) {
        entries.push({ name: extra.name, bytes: extra.bytes });
      }

      showToast('正在打包固件压缩包...');
      const zipBytes = await WqxArchive.createZip(entries, { compress: false });
      const base = (state.sourceArchiveName || norFileName).replace(/\.(zip|lavadevice|nor)$/i, '');
      const ext = isLava ? '.lavadevice' : '.zip';
      downloadBlob(zipBytes, `${base}_modified${ext}`, 'application/zip');
      showToast(`已导出固件包 ${base}_modified${ext}（含 ${entries.length} 个文件）`);
    } catch (err) {
      showToast(`打包失败：${err.message}`, true);
    }
  });

  // ==================== NAND Storage Visualization ====================
  function renderStorageViz() {
    if (!state.fs) return;
    const rep = state.fs.getStorageReport();
    state.lastStorageReport = rep;

    const total = Math.max(1, rep.totalBlocks);
    const sysPct = (rep.systemBlocks / total) * 100;
    const usedPct = (rep.userUsedBlocks / total) * 100;
    const freePct = Math.max(0, 100 - sysPct - usedPct);

    $('viz-summary-text').textContent =
      `总计 ${formatSize(rep.totalBytes)} · 系统区 ${formatSize(rep.systemBytes)} (${sysPct.toFixed(1)}%) · ` +
      `用户已用 ${formatSize(rep.userUsedBytes)} (${usedPct.toFixed(1)}%) · ` +
      `剩余可用 ${formatSize(rep.userFreeBytes)} (${rep.userFreeBlocks} 块)`;

    $('cap-seg-sys').style.width = `${sysPct.toFixed(2)}%`;
    $('cap-seg-used').style.width = `${usedPct.toFixed(2)}%`;
    $('cap-seg-free').style.width = `${freePct.toFixed(2)}%`;

    $('storage-viz-details').classList.toggle('hidden', !state.vizExpanded);
    $('btn-toggle-viz').textContent = state.vizExpanded ? '收起详情' : '展开详情';
    $('btn-toggle-viz').setAttribute('aria-expanded', String(state.vizExpanded));

    if (!state.vizExpanded) return;

    // 1. Render NAND physical block allocation map
    const canvas = $('nand-block-map');
    const cols = rep.totalBlocks > 2560 ? 128 : 64;
    const rows = Math.ceil(rep.totalBlocks / cols);
    const cellW = Math.floor(640 / cols);
    const cellH = Math.max(2, Math.floor(84 / rows));
    canvas.width = cols * cellW;
    canvas.height = rows * cellH;
    state.blockMapGeom = { cols, rows, cellW, cellH, totalBlocks: rep.totalBlocks };

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f6f5f0';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const colors = ['#8c6d3f', '#186446', '#e2e0d6'];
    const gap = cellW >= 4 && cellH >= 3 ? 1 : 0;
    for (let pb = 0; pb < rep.totalBlocks; pb++) {
      const col = pb % cols;
      const row = Math.floor(pb / cols);
      ctx.fillStyle = colors[rep.blockStates[pb]] || '#e2e0d6';
      ctx.fillRect(col * cellW, row * cellH, Math.max(1, cellW - gap), Math.max(1, cellH - gap));
    }

    // 2. Render Top Folders / Top Files breakdown
    renderStorageRankList();
  }

  function renderStorageRankList() {
    const rep = state.lastStorageReport;
    const container = $('viz-rank-list');
    if (!rep) {
      container.innerHTML = '';
      return;
    }

    const items = state.vizRankMode === 'dirs' ? rep.rootBreakdown : rep.topFiles;
    const maxBytes = Math.max(1, items[0] ? (items[0].bytes ?? items[0].size) : 1);

    container.innerHTML = '';
    items.forEach((item) => {
      const sz = item.bytes !== undefined ? item.bytes : item.size;
      const pct = Math.max(2, (sz / maxBytes) * 100);
      const row = document.createElement('div');
      row.className = 'viz-rank-row';
      const label = state.vizRankMode === 'dirs' ? (item.isDir ? `/${item.name}` : item.name) : item.path;
      row.title = `${label} · ${formatSize(sz)} (${item.blocks} 块)`;
      row.innerHTML = `
        <span class="viz-rank-name">${escapeHtml(label)}</span>
        <div class="viz-rank-track"><div class="viz-rank-fill ${item.isSystem ? 'sys' : ''}" style="width:${pct.toFixed(1)}%"></div></div>
        <span class="viz-rank-size">${formatSize(sz)}</span>
      `;
      row.addEventListener('click', () => {
        if (!state.fs) return;
        if (state.vizRankMode === 'dirs' && item.isDir) {
          state.dirStack = [{ id: 0, name: '/' }, { id: item.inodeId, name: item.name }];
          state.checkedIds.clear();
          state.selectedEntry = null;
          state.selectedBytes = null;
          renderDirectory();
          renderInspector();
        } else {
          // 跳转到对应文件并选中预览
          const ino = state.fs.inodes.get(item.inodeId);
          if (!ino) return;
          selectFile({
            inodeId: item.inodeId,
            name: item.name,
            isDir: false,
            size: state.fs.getInodeSize(ino),
            mode: ino.mode,
            blocks: state.fs.getInodeBlockCount(ino),
            isSystem: item.isSystem,
          });
        }
      });
      container.appendChild(row);
    });
  }

  $('btn-toggle-viz').addEventListener('click', () => {
    state.vizExpanded = !state.vizExpanded;
    renderStorageViz();
  });

  document.querySelectorAll('.viz-rank-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.viz-rank-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.vizRankMode = btn.dataset.rank;
      renderStorageRankList();
    });
  });

  $('nand-block-map').addEventListener('mousemove', (e) => {
    const geom = state.blockMapGeom;
    const rep = state.lastStorageReport;
    if (!geom || !rep) return;
    const rect = e.target.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * e.target.width;
    const y = ((e.clientY - rect.top) / rect.height) * e.target.height;
    const col = Math.min(geom.cols - 1, Math.max(0, Math.floor(x / geom.cellW)));
    const row = Math.min(geom.rows - 1, Math.max(0, Math.floor(y / geom.cellH)));
    const pb = row * geom.cols + col;
    if (pb < 0 || pb >= geom.totalBlocks) return;
    const cb = pb + 2;
    const st = rep.blockStates[pb];
    const stLabel = st === 0 ? '系统区' : st === 1 ? '用户已用' : '剩余可用';
    $('viz-block-hover').textContent = `Chip 0x${cb.toString(16).toUpperCase().padStart(4, '0')} (物理 #${pb}) · ${stLabel}`;
  });

  $('nand-block-map').addEventListener('mouseleave', () => {
    $('viz-block-hover').textContent = '悬停查看芯片块状态';
  });

  // ==================== File Browser, View Modes, Drag-and-Drop & CRUD ====================
  function getCurrentDir() {
    return state.dirStack[state.dirStack.length - 1];
  }

  function getDisplayedEntries() {
    const cur = getCurrentDir();
    let entries = state.fs.listDirectory(cur.id, {
      sortBy: state.sortMode,
      dirsFirst: state.dirsFirst,
    });
    const q = state.searchQuery.trim().toLowerCase();
    if (q) {
      entries = entries.filter((e) => e.name.toLowerCase().includes(q));
    }
    return entries;
  }

  function clearAllDragHighlights() {
    document.querySelectorAll('.drag-insert-before, .drag-insert-after, .drag-into-folder, .is-dragging-item').forEach((el) => {
      el.classList.remove('drag-insert-before', 'drag-insert-after', 'drag-into-folder', 'is-dragging-item');
    });
  }

  function renderBreadcrumb() {
    const el = $('breadcrumb');
    el.innerHTML = '';
    const cur = getCurrentDir();
    state.dirStack.forEach((node, idx) => {
      const btn = document.createElement('button');
      btn.className = 'crumb';
      btn.textContent = node.name;
      btn.addEventListener('click', () => {
        state.dirStack = state.dirStack.slice(0, idx + 1);
        state.checkedIds.clear();
        state.selectedEntry = null;
        state.selectedBytes = null;
        renderDirectory();
        renderInspector();
      });

      // 支持将当前目录文件拖拽到面包屑上的任意祖先目录实现“移出到上级目录”
      if (node.id !== cur.id) {
        btn.addEventListener('dragover', (e) => {
          if (state.draggedInodeId === null) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          btn.classList.add('drag-into-folder');
        });
        btn.addEventListener('dragleave', () => btn.classList.remove('drag-into-folder'));
        btn.addEventListener('drop', (e) => {
          btn.classList.remove('drag-into-folder');
          if (state.draggedInodeId === null) return;
          e.preventDefault();
          e.stopPropagation();
          const draggedId = state.draggedInodeId;
          state.draggedInodeId = null;
          clearAllDragHighlights();
          try {
            state.fs.moveEntry(cur.id, draggedId, node.id);
            state.checkedIds.delete(draggedId);
            if (state.selectedEntry && state.selectedEntry.inodeId === draggedId) {
              state.selectedEntry = null;
              state.selectedBytes = null;
            }
            refreshAllViews();
            showToast(`已移动到目录 ${node.name}`);
          } catch (err) {
            showToast(`移动失败：${err.message}`, true);
          }
        });
      }

      el.appendChild(btn);
      if (idx < state.dirStack.length - 1) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '/';
        el.appendChild(sep);
      }
    });
  }

  function updateBatchBar(entries) {
    const bar = $('batch-bar');
    const validIds = new Set(entries.map((e) => e.inodeId));
    for (const id of Array.from(state.checkedIds)) {
      if (!validIds.has(id)) state.checkedIds.delete(id);
    }
    const count = state.checkedIds.size;
    bar.classList.toggle('hidden', count === 0);
    $('batch-count').textContent = `已选择 ${count} 项`;
    const allChk = $('chk-select-all');
    allChk.checked = entries.length > 0 && count === entries.length;
    allChk.indeterminate = count > 0 && count < entries.length;
  }

  function bindEntryDragAndDrop(el, item, idx, entries, cur, isSystemDir, isGrid) {
    if (isSystemDir || item.isSystem) return;
    el.setAttribute('draggable', 'true');

    el.addEventListener('dragstart', (e) => {
      state.draggedInodeId = item.inodeId;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-wqx-inode', String(item.inodeId));
      el.classList.add('is-dragging-item');
    });

    el.addEventListener('dragend', () => {
      state.draggedInodeId = null;
      clearAllDragHighlights();
    });

    el.addEventListener('dragover', (e) => {
      if (state.draggedInodeId === null || state.draggedInodeId === item.inodeId) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';

      const rect = el.getBoundingClientRect();
      const ratio = isGrid
        ? (e.clientX - rect.left) / Math.max(1, rect.width)
        : (e.clientY - rect.top) / Math.max(1, rect.height);

      el.classList.remove('drag-insert-before', 'drag-insert-after', 'drag-into-folder');

      // 拖到文件夹中部区域 => 移入文件夹；拖到边缘 => 排序插入
      if (item.isDir && !item.isSystem && ratio >= 0.25 && ratio <= 0.75) {
        el.classList.add('drag-into-folder');
        el.dataset.dropAction = 'into';
      } else if (ratio < 0.5) {
        el.classList.add('drag-insert-before');
        el.dataset.dropAction = 'before';
      } else {
        el.classList.add('drag-insert-after');
        el.dataset.dropAction = 'after';
      }
    });

    el.addEventListener('dragleave', () => {
      el.classList.remove('drag-insert-before', 'drag-insert-after', 'drag-into-folder');
    });

    el.addEventListener('drop', (e) => {
      if (state.draggedInodeId === null) return;
      e.preventDefault();
      e.stopPropagation();
      const draggedId = state.draggedInodeId;
      const action = el.dataset.dropAction || 'before';
      state.draggedInodeId = null;
      clearAllDragHighlights();

      if (draggedId === item.inodeId) return;

      if (action === 'into' && item.isDir) {
        try {
          state.fs.moveEntry(cur.id, draggedId, item.inodeId);
          state.checkedIds.delete(draggedId);
          if (state.selectedEntry && state.selectedEntry.inodeId === draggedId) {
            state.selectedEntry = null;
            state.selectedBytes = null;
          }
          refreshAllViews();
          showToast(`已移入文件夹 ${item.name}`);
        } catch (err) {
          showToast(`移动失败：${err.message}`, true);
        }
        return;
      }

      // 拖拽排序并写回当前目录
      if (state.searchQuery.trim()) {
        showToast('筛选状态下暂不支持拖拽排序，请先清空搜索框', true);
        return;
      }
      const ids = entries.map((en) => en.inodeId);
      const fromPos = ids.indexOf(draggedId);
      if (fromPos < 0) return;
      ids.splice(fromPos, 1);
      let targetPos = ids.indexOf(item.inodeId);
      if (targetPos < 0) return;
      if (action === 'after') targetPos += 1;
      ids.splice(targetPos, 0, draggedId);

      try {
        state.fs.sortAndWriteDirectory(cur.id, { mode: 'custom', orderedInodeIds: ids });
        setActiveSortButton('raw');
        refreshAllViews();
        showToast('已按拖拽顺序写回目录');
      } catch (err) {
        showToast(`排序写回失败：${err.message}`, true);
      }
    });
  }

  function handleRenameItem(cur, item) {
    const nextName = prompt('输入新名称（GBK 编码不超过 14 字节）：', item.name);
    if (!nextName || nextName.trim() === item.name) return;
    try {
      state.fs.renameEntry(cur.id, item.inodeId, nextName.trim());
      if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
        state.selectedEntry = { ...state.selectedEntry, name: nextName.trim() };
      }
      refreshAllViews();
      showToast(`已重命名为 ${nextName.trim()}`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function handleDeleteItem(cur, item) {
    let recursive = false;
    if (item.isDir) {
      const subCount = state.fs.listDirectory(item.inodeId, { sortBy: 'raw' }).length;
      if (subCount > 0) {
        if (!confirm(`文件夹 "${item.name}" 包含 ${subCount} 项，确定递归删除其全部内容吗？`)) return;
        recursive = true;
      } else if (!confirm(`确定删除空文件夹 "${item.name}" 吗？`)) {
        return;
      }
    } else if (!confirm(`确定删除文件 "${item.name}" 吗？`)) {
      return;
    }

    try {
      state.fs.deleteEntry(cur.id, item.inodeId, { recursive });
      state.checkedIds.delete(item.inodeId);
      if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
        state.selectedEntry = null;
        state.selectedBytes = null;
      }
      refreshAllViews();
      showToast(`已删除：${item.name}`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function openEntry(item) {
    if (item.isDir) {
      state.dirStack.push({ id: item.inodeId, name: item.name });
      state.checkedIds.clear();
      state.selectedEntry = null;
      state.selectedBytes = null;
      state.searchQuery = '';
      $('fs-search').value = '';
      renderDirectory();
      renderInspector();
    } else {
      selectFile(item);
    }
  }

  function renderDirectory() {
    if (!state.fs) return;
    renderBreadcrumb();
    const cur = getCurrentDir();
    const curIno = state.fs.inodes.get(cur.id);
    const isSystemDir = curIno && curIno.ptrs[0] !== 0xffff && curIno.ptrs[0] < state.fs.userStart;
    $('btn-write-order').disabled = Boolean(isSystemDir);

    const entries = getDisplayedEntries();
    updateBatchBar(entries);
    $('dir-summary').textContent = `共 ${entries.length} 项${isSystemDir ? '（系统区只读目录）' : ''}`;

    const isGrid = state.viewMode === 'grid';
    $('file-table').classList.toggle('hidden', isGrid);
    $('file-grid').classList.toggle('hidden', !isGrid);

    if (isGrid) {
      renderGridView(entries, cur, isSystemDir);
    } else {
      renderListView(entries, cur, isSystemDir);
    }
  }

  function renderListView(entries, cur, isSystemDir) {
    const tbody = $('file-tbody');
    tbody.innerHTML = '';

    if (entries.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:28px;">当前目录为空</td></tr>';
      return;
    }

    const canStepReorder = state.sortMode === 'raw' && !state.searchQuery.trim() && !isSystemDir;

    entries.forEach((item, idx) => {
      const tr = document.createElement('tr');
      if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
        tr.classList.add('selected');
      }

      const badge = item.isDir
        ? '<span class="badge badge-dir">DIR</span>'
        : item.isSystem
        ? '<span class="badge badge-sys">SYS</span>'
        : '<span class="badge badge-file">FILE</span>';

      const iconSvg = item.isDir
        ? '<svg class="entry-icon entry-icon--dir" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'
        : '<svg class="entry-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';

      const grip = !isSystemDir && !item.isSystem
        ? '<span class="drag-grip" title="拖拽排序或拖入文件夹">⋮⋮</span>'
        : '';

      const moveBtns = canStepReorder
        ? `<button class="icon-btn act-up" title="上移" ${idx === 0 ? 'disabled' : ''}>↑</button><button class="icon-btn act-down" title="下移" ${idx === entries.length - 1 ? 'disabled' : ''}>↓</button>`
        : '';

      tr.innerHTML = `
        <td class="col-chk"><input type="checkbox" class="row-chk" ${state.checkedIds.has(item.inodeId) ? 'checked' : ''} aria-label="选择 ${escapeHtml(item.name)}" /></td>
        <td class="col-ord num">${item.slotIndex}</td>
        <td><button type="button" class="entry-btn">${grip}${iconSvg}<span>${escapeHtml(item.name)}</span></button></td>
        <td class="col-type">${badge}</td>
        <td class="col-size num">${item.isDir ? '—' : formatSize(item.size)}</td>
        <td class="col-ino num">#${item.inodeId}</td>
        <td class="col-act">
          <div class="row-actions">
            ${moveBtns}
            ${!item.isSystem && !isSystemDir ? '<button type="button" class="btn btn-ghost btn-xs act-ren">重命名</button>' : ''}
            ${!item.isDir ? '<button type="button" class="btn btn-ghost btn-xs act-exp">导出</button>' : ''}
            ${!item.isSystem && !isSystemDir ? '<button type="button" class="btn btn-danger btn-xs act-del">删除</button>' : ''}
          </div>
        </td>
      `;

      bindEntryDragAndDrop(tr, item, idx, entries, cur, isSystemDir, false);

      tr.querySelector('.row-chk').addEventListener('change', (ev) => {
        if (ev.target.checked) state.checkedIds.add(item.inodeId);
        else state.checkedIds.delete(item.inodeId);
        updateBatchBar(entries);
      });

      tr.querySelector('.entry-btn').addEventListener('click', () => openEntry(item));

      const upBtn = tr.querySelector('.act-up');
      if (upBtn) upBtn.addEventListener('click', () => moveEntryInDir(cur.id, entries, idx, idx - 1));
      const downBtn = tr.querySelector('.act-down');
      if (downBtn) downBtn.addEventListener('click', () => moveEntryInDir(cur.id, entries, idx, idx + 1));

      const renBtn = tr.querySelector('.act-ren');
      if (renBtn) renBtn.addEventListener('click', () => handleRenameItem(cur, item));

      const expBtn = tr.querySelector('.act-exp');
      if (expBtn) {
        expBtn.addEventListener('click', () => {
          const data = state.fs.readFile(item.inodeId);
          downloadBlob(data, item.name);
        });
      }

      const delBtn = tr.querySelector('.act-del');
      if (delBtn) delBtn.addEventListener('click', () => handleDeleteItem(cur, item));

      tbody.appendChild(tr);
    });
  }

  function renderGridView(entries, cur, isSystemDir) {
    const grid = $('file-grid');
    grid.innerHTML = '';

    if (entries.length === 0) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:var(--muted);padding:32px;">当前目录为空</div>';
      return;
    }

    entries.forEach((item, idx) => {
      const tile = document.createElement('div');
      tile.className = 'grid-tile';
      if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
        tile.classList.add('selected');
      }

      const ext = item.isDir ? '' : getFileExt(item.name);
      const iconCls = item.isDir ? 'tile-icon tile-icon--dir' : item.isSystem ? 'tile-icon tile-icon--sys' : 'tile-icon';
      const svg = item.isDir
        ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'
        : ext === 'LAV'
        ? '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="2"/><polyline points="9 9 12 12 9 15"/><line x1="13" y1="15" x2="16" y2="15"/></svg>'
        : '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';

      tile.innerHTML = `
        <div class="tile-top">
          <input type="checkbox" class="row-chk" ${state.checkedIds.has(item.inodeId) ? 'checked' : ''} aria-label="选择 ${escapeHtml(item.name)}" />
          <span class="tile-slot">#${item.slotIndex}</span>
        </div>
        <div class="${iconCls}">
          ${svg}
          ${ext ? `<span class="tile-ext">${escapeHtml(ext)}</span>` : item.isSystem ? '<span class="tile-ext">SYS</span>' : ''}
        </div>
        <div class="tile-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
        <div class="tile-meta">${item.isDir ? '目录' : formatSize(item.size)}</div>
        <div class="tile-actions">
          ${!item.isSystem && !isSystemDir ? '<button type="button" class="btn btn-ghost btn-xs act-ren">改名</button>' : ''}
          ${!item.isDir ? '<button type="button" class="btn btn-ghost btn-xs act-exp">导出</button>' : ''}
          ${!item.isSystem && !isSystemDir ? '<button type="button" class="btn btn-danger btn-xs act-del">删</button>' : ''}
        </div>
      `;

      bindEntryDragAndDrop(tile, item, idx, entries, cur, isSystemDir, true);

      tile.querySelector('.row-chk').addEventListener('click', (ev) => ev.stopPropagation());
      tile.querySelector('.row-chk').addEventListener('change', (ev) => {
        if (ev.target.checked) state.checkedIds.add(item.inodeId);
        else state.checkedIds.delete(item.inodeId);
        updateBatchBar(entries);
      });

      tile.addEventListener('click', () => openEntry(item));

      const renBtn = tile.querySelector('.act-ren');
      if (renBtn) {
        renBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          handleRenameItem(cur, item);
        });
      }
      const expBtn = tile.querySelector('.act-exp');
      if (expBtn) {
        expBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          downloadBlob(state.fs.readFile(item.inodeId), item.name);
        });
      }
      const delBtn = tile.querySelector('.act-del');
      if (delBtn) {
        delBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          handleDeleteItem(cur, item);
        });
      }

      grid.appendChild(tile);
    });
  }

  function moveEntryInDir(dirId, entries, fromIdx, toIdx) {
    if (toIdx < 0 || toIdx >= entries.length) return;
    const ids = entries.map((e) => e.inodeId);
    const tmp = ids[fromIdx];
    ids[fromIdx] = ids[toIdx];
    ids[toIdx] = tmp;
    try {
      state.fs.sortAndWriteDirectory(dirId, { mode: 'custom', orderedInodeIds: ids });
      refreshAllViews();
      showToast('已更新目录磁盘顺序');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // View mode toggle (List / Large Icons)
  document.querySelectorAll('.view-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.view-mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.viewMode = btn.dataset.viewMode;
      renderDirectory();
    });
  });

  // Sort mode controls
  document.querySelectorAll('.sort-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveSortButton(btn.dataset.sort);
      renderDirectory();
    });
  });

  $('chk-dirs-first').addEventListener('change', (e) => {
    state.dirsFirst = e.target.checked;
    renderDirectory();
  });

  $('fs-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderDirectory();
  });

  $('btn-write-order').addEventListener('click', () => {
    if (!state.fs) return;
    const cur = getCurrentDir();
    try {
      let count;
      if (state.sortMode === 'raw') {
        const rawIds = state.fs.listDirectory(cur.id, { sortBy: 'raw' }).map((e) => e.inodeId);
        count = state.fs.sortAndWriteDirectory(cur.id, { mode: 'custom', orderedInodeIds: rawIds });
        showToast(`已按原始顺序紧缩并写回当前目录（${count} 项）`);
      } else if (state.sortMode === 'size-desc') {
        const sortedIds = state.fs.listDirectory(cur.id, { sortBy: 'size-desc', dirsFirst: state.dirsFirst }).map((e) => e.inodeId);
        count = state.fs.sortAndWriteDirectory(cur.id, { mode: 'custom', orderedInodeIds: sortedIds });
        setActiveSortButton('raw');
        showToast(`已按文件大小排序写回当前目录（${count} 项）`);
      } else {
        count = state.fs.sortAndWriteDirectory(cur.id, { mode: state.sortMode, dirsFirst: state.dirsFirst });
        setActiveSortButton('raw');
        showToast(`已按文件名排序写入目录块（${count} 项），当前已切换为磁盘原始顺序`);
      }
      refreshAllViews();
    } catch (err) {
      showToast(`写入排序失败：${err.message}`, true);
    }
  });

  $('btn-sort-all-dirs').addEventListener('click', () => {
    if (!state.fs) return;
    const effectiveMode = state.sortMode === 'name-desc' ? 'name-desc' : 'name-asc';
    const label = effectiveMode === 'name-desc' ? '名称 Z→A' : '名称 A→Z';
    if (!confirm(`确定按“${label}${state.dirsFirst ? ' · 目录优先' : ''}”对全盘所有用户区目录执行整体排序并写回 NAND 吗？`)) {
      return;
    }
    try {
      const res = state.fs.sortAllUserDirectories({ mode: effectiveMode, dirsFirst: state.dirsFirst });
      setActiveSortButton('raw');
      refreshAllViews();
      showToast(`全盘整体排序完成：已写回 ${res.sortedDirs} 个目录，共 ${res.totalEntries} 个目录项`);
    } catch (err) {
      showToast(`整体排序失败：${err.message}`, true);
    }
  });

  // Select all & Batch actions
  $('chk-select-all').addEventListener('change', (e) => {
    const entries = getDisplayedEntries();
    if (e.target.checked) {
      entries.forEach((item) => state.checkedIds.add(item.inodeId));
    } else {
      state.checkedIds.clear();
    }
    renderDirectory();
  });

  $('btn-batch-clear').addEventListener('click', () => {
    state.checkedIds.clear();
    renderDirectory();
  });

  function collectFilesForExport(dirInoId, prefix, entryList, outFiles) {
    for (const item of entryList) {
      const relPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDir) {
        const children = state.fs.listDirectory(item.inodeId, { sortBy: 'raw' });
        collectFilesForExport(item.inodeId, relPath, children, outFiles);
      } else {
        outFiles.push({ name: relPath, flatName: item.name, bytes: state.fs.readFile(item.inodeId) });
      }
    }
  }

  $('btn-batch-export-multi').addEventListener('click', () => {
    if (!state.fs || state.checkedIds.size === 0) return;
    const entries = getDisplayedEntries().filter((e) => state.checkedIds.has(e.inodeId));
    const files = [];
    collectFilesForExport(getCurrentDir().id, '', entries, files);
    if (files.length === 0) {
      showToast('所选项中没有可导出的文件', true);
      return;
    }
    downloadMultiple(files.map((f) => ({ name: f.flatName, bytes: f.bytes })));
    showToast(`已触发导出 ${files.length} 个文件`);
  });

  $('btn-batch-export-zip').addEventListener('click', async () => {
    if (!state.fs || state.checkedIds.size === 0) return;
    const entries = getDisplayedEntries().filter((e) => state.checkedIds.has(e.inodeId));
    const files = [];
    collectFilesForExport(getCurrentDir().id, '', entries, files);
    if (files.length === 0) {
      showToast('所选项中没有可打包的文件', true);
      return;
    }
    try {
      const zipBytes = await WqxArchive.createZip(
        files.map((f) => ({ name: f.name, bytes: f.bytes })),
        { compress: true }
      );
      const curName = getCurrentDir().name === '/' ? 'wqx_files' : getCurrentDir().name;
      downloadBlob(zipBytes, `${curName}_export.zip`, 'application/zip');
      showToast(`已打包导出 ${files.length} 个文件`);
    } catch (err) {
      showToast(`打包失败：${err.message}`, true);
    }
  });

  $('btn-batch-delete').addEventListener('click', () => {
    if (!state.fs || state.checkedIds.size === 0) return;
    const cur = getCurrentDir();
    const targets = getDisplayedEntries().filter((e) => state.checkedIds.has(e.inodeId) && !e.isSystem);
    if (targets.length === 0) {
      showToast('所选项均为系统保护文件，无法删除', true);
      return;
    }
    if (!confirm(`确定删除选中的 ${targets.length} 项（非空文件夹将递归删除）吗？`)) return;
    let deleted = 0;
    for (const item of targets) {
      try {
        state.fs.deleteEntry(cur.id, item.inodeId, { recursive: true });
        state.checkedIds.delete(item.inodeId);
        if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
          state.selectedEntry = null;
          state.selectedBytes = null;
        }
        deleted++;
      } catch (err) {
        showToast(`删除 ${item.name} 失败：${err.message}`, true);
      }
    }
    if (deleted > 0) {
      refreshAllViews();
      showToast(`已批量删除 ${deleted} 项`);
    }
  });

  // External OS file drop into current directory
  async function importFilesToCurrentDir(fileList) {
    if (!state.fs) return;
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    const cur = getCurrentDir();
    let ok = 0;
    for (const file of files) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        state.fs.importFile(cur.id, file.name, bytes);
        ok++;
      } catch (err) {
        showToast(`导入 ${file.name} 失败：${err.message}`, true);
      }
    }
    if (ok > 0) {
      refreshAllViews();
      showToast(`已导入 ${ok} 个文件到 ${cur.name}`);
    }
  }

  $('input-import-file').addEventListener('change', (e) => {
    importFilesToCurrentDir(e.target.files);
    e.target.value = '';
  });

  const tableDrop = $('file-table-drop');
  ['dragenter', 'dragover'].forEach((ev) => {
    tableDrop.addEventListener(ev, (e) => {
      if (state.draggedInodeId !== null) return;
      e.preventDefault();
      tableDrop.classList.add('is-dragging');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    tableDrop.addEventListener(ev, (e) => {
      tableDrop.classList.remove('is-dragging');
      if (state.draggedInodeId !== null) return;
      e.preventDefault();
    });
  });
  tableDrop.addEventListener('drop', (e) => {
    if (state.draggedInodeId !== null) return;
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      importFilesToCurrentDir(e.dataTransfer.files);
    }
  });

  $('btn-new-file').addEventListener('click', () => {
    if (!state.fs) return;
    const name = prompt('请输入新文件名（GBK 编码不超过 14 字节，如 note.txt）：');
    if (!name || !name.trim()) return;
    const cur = getCurrentDir();
    try {
      const id = state.fs.importFile(cur.id, name.trim(), new Uint8Array(0));
      refreshAllViews();
      const created = state.fs.listDirectory(cur.id, { sortBy: 'raw' }).find((e) => e.inodeId === id);
      if (created) {
        state.inspectorView = 'edit';
        document.querySelectorAll('.mini-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === 'edit'));
        selectFile(created);
      }
      showToast(`已创建文件：${name.trim()}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('btn-mkdir').addEventListener('click', () => {
    if (!state.fs) return;
    const name = prompt('请输入新文件夹名称（GBK 编码不超过 14 字节）：');
    if (!name || !name.trim()) return;
    const cur = getCurrentDir();
    try {
      state.fs.createDirectory(cur.id, name.trim());
      refreshAllViews();
      showToast(`已新建目录：${name.trim()}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // ==================== Inspector & In-place Editor ====================
  function selectFile(item) {
    state.selectedEntry = item;
    try {
      state.selectedBytes = state.fs.readFile(item.inodeId);
    } catch (err) {
      state.selectedBytes = null;
      showToast(`读取失败：${err.message}`, true);
    }
    renderDirectory();
    renderInspector();
  }

  function renderInspector() {
    const title = $('inspector-title');
    const meta = $('inspector-meta');
    const body = $('inspector-body');
    const editorWrap = $('inspector-editor-wrap');
    const textarea = $('inspector-textarea');
    const expBtn = $('btn-export-selected');
    const replaceInput = $('input-replace-file');
    const replaceLbl = $('lbl-replace-file');

    if (!state.selectedEntry || !state.selectedBytes) {
      title.textContent = '未选择文件';
      meta.textContent = '点击左侧文件查看 Hex / GBK 内容或直接编辑';
      body.textContent = '';
      body.classList.remove('hidden');
      editorWrap.classList.add('hidden');
      expBtn.disabled = true;
      replaceInput.disabled = true;
      replaceLbl.classList.add('disabled');
      return;
    }

    const e = state.selectedEntry;
    const canEdit = !e.isSystem;
    title.textContent = e.name;
    meta.textContent = `Inode #${e.inodeId} · ${state.selectedBytes.length.toLocaleString()} B · ${e.blocks} 块 · mode 0x${e.mode.toString(16).toUpperCase()}${e.isSystem ? ' · 系统只读' : ''}`;
    expBtn.disabled = false;
    replaceInput.disabled = !canEdit;
    replaceLbl.classList.toggle('disabled', !canEdit);

    if (state.inspectorView === 'edit') {
      body.classList.add('hidden');
      editorWrap.classList.remove('hidden');
      textarea.value = WqxGbk.decodeGbk(state.selectedBytes);
      textarea.readOnly = !canEdit;
      $('btn-save-edit').disabled = !canEdit;
      $('editor-byte-count').textContent = canEdit
        ? `${state.selectedBytes.length.toLocaleString()} 字节 (GBK)`
        : '系统区文件仅只读，不可编辑保存';
    } else {
      body.classList.remove('hidden');
      editorWrap.classList.add('hidden');
      if (state.inspectorView === 'hex') {
        body.textContent = formatHexDump(state.selectedBytes);
      } else {
        body.textContent = WqxGbk.decodeGbk(
          state.selectedBytes.subarray(0, Math.min(state.selectedBytes.length, 65536))
        );
      }
    }
  }

  document.querySelectorAll('.mini-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.mini-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.inspectorView = btn.dataset.view;
      renderInspector();
    });
  });

  $('inspector-textarea').addEventListener('input', (e) => {
    if (!state.selectedEntry || state.selectedEntry.isSystem) return;
    const encoded = WqxGbk.encodeGbk(e.target.value);
    $('editor-byte-count').textContent = `${encoded.length.toLocaleString()} 字节 (GBK · 未保存)`;
  });

  $('btn-save-edit').addEventListener('click', () => {
    if (!state.fs || !state.selectedEntry || state.selectedEntry.isSystem) return;
    try {
      const encoded = WqxGbk.encodeGbk($('inspector-textarea').value);
      state.fs.updateFileContent(state.selectedEntry.inodeId, encoded);
      state.selectedBytes = state.fs.readFile(state.selectedEntry.inodeId);
      const updatedIno = state.fs.inodes.get(state.selectedEntry.inodeId);
      state.selectedEntry = {
        ...state.selectedEntry,
        size: state.fs.getInodeSize(updatedIno),
        blocks: state.fs.getInodeBlockCount(updatedIno),
      };
      refreshAllViews();
      showToast(`已保存 ${state.selectedEntry.name}（${encoded.length.toLocaleString()} B）`);
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
    }
  });

  $('input-replace-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !state.fs || !state.selectedEntry || state.selectedEntry.isSystem) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      state.fs.updateFileContent(state.selectedEntry.inodeId, bytes);
      state.selectedBytes = state.fs.readFile(state.selectedEntry.inodeId);
      const updatedIno = state.fs.inodes.get(state.selectedEntry.inodeId);
      state.selectedEntry = {
        ...state.selectedEntry,
        size: state.fs.getInodeSize(updatedIno),
        blocks: state.fs.getInodeBlockCount(updatedIno),
      };
      refreshAllViews();
      showToast(`已替换 ${state.selectedEntry.name} 内容（${formatSize(bytes.length)}）`);
    } catch (err) {
      showToast(`替换失败：${err.message}`, true);
    }
  });

  $('btn-export-selected').addEventListener('click', () => {
    if (state.selectedEntry && state.selectedBytes) {
      downloadBlob(state.selectedBytes, state.selectedEntry.name);
    }
  });

  $('btn-load-ccg').addEventListener('click', () => {
    if (!state.fs) return;
    const ccgIno = state.fs.findByPath('/sysdir/CCG.BIN');
    if (!ccgIno) {
      showToast('当前镜像中未找到 /sysdir/CCG.BIN', true);
      return;
    }
    const bytes = state.fs.readFile(ccgIno.id);
    loadCcgBytes(bytes, `${state.fs.signature} /sysdir/CCG.BIN`);
    document.querySelector('.nav-tab[data-tab="font"]').click();
  });

  // ==================== TAB 2: CCG Font Utility ====================
  function loadCcgBytes(bytes, labelText) {
    try {
      state.ccgFont = new WqxCcg.WqxCcgFont(bytes);
      const lbl = $('label-ccg');
      lbl.textContent = `${labelText} (${bytes.length.toLocaleString()} B)`;
      lbl.className = 'util-status ok';
      $('font-empty').classList.add('hidden');
      $('font-loaded').classList.remove('hidden');
      ['btn-exp-gbk16', 'btn-exp-gbk12', 'btn-exp-asc16', 'btn-exp-asc12', 'btn-exp-icons-h', 'btn-exp-icons-png'].forEach(
        (id) => ($(id).disabled = false)
      );
      renderTextPreview();
      renderIconGrid();
      inspectIcon(0);
      showToast('CCG.BIN 字库已加载');
    } catch (err) {
      showToast(`CCG.BIN 解析失败：${err.message}`, true);
    }
  }

  $('input-ccg').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    loadCcgBytes(bytes, file.name);
  });

  function renderTextPreview() {
    if (!state.ccgFont) return;
    const text = $('preview-text').value || '';
    const size = parseInt($('preview-size').value, 10);
    const scale = parseInt($('preview-scale').value, 10);
    const theme = $('preview-theme').value;
    const bg = theme === 'lcd' ? '#a6bd74' : '#171614';
    const fg = theme === 'lcd' ? '#1c2b17' : '#f6f5f0';

    const glyphs = [];
    let totalW = 0;
    for (const ch of text) {
      const g = state.ccgFont.getGlyphForChar(ch, size);
      const w = g ? g.w : size / 2;
      glyphs.push({ g, w });
      totalW += w + 1;
    }

    const pad = 8;
    const canvas = $('text-canvas');
    canvas.width = Math.max(320, (totalW + pad * 2) * scale);
    canvas.height = (size + pad * 2) * scale;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = fg;

    let cursorX = pad;
    for (const { g, w } of glyphs) {
      if (g) {
        for (let y = 0; y < g.h; y++) {
          for (let x = 0; x < g.w; x++) {
            if (WqxCcg.WqxCcgFont.getPixel(g, x, y)) {
              ctx.fillRect((cursorX + x) * scale, (pad + y) * scale, scale, scale);
            }
          }
        }
      }
      cursorX += w + 1;
    }
  }

  ['preview-text', 'preview-size', 'preview-scale', 'preview-theme'].forEach((id) => {
    $(id).addEventListener('input', renderTextPreview);
    $(id).addEventListener('change', renderTextPreview);
  });

  function renderIconGrid() {
    const grid = $('icon-grid');
    grid.innerHTML = '';
    for (let i = 0; i < 570; i++) {
      const g = state.ccgFont.getIcon16x16(i);
      const cell = document.createElement('div');
      cell.className = 'icon-cell';
      cell.dataset.idx = i;
      const cv = document.createElement('canvas');
      cv.width = 32;
      cv.height = 32;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#f6f5f0';
      ctx.fillRect(0, 0, 32, 32);
      ctx.fillStyle = '#186446';
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          if (WqxCcg.WqxCcgFont.getPixel(g, x, y)) {
            ctx.fillRect(x * 2, y * 2, 2, 2);
          }
        }
      }
      const lbl = document.createElement('span');
      lbl.textContent = i;
      cell.appendChild(cv);
      cell.appendChild(lbl);
      cell.addEventListener('click', () => inspectIcon(i));
      grid.appendChild(cell);
    }
  }

  function inspectIcon(idx) {
    if (!state.ccgFont) return;
    document.querySelectorAll('.icon-cell').forEach((c) => c.classList.toggle('active', Number(c.dataset.idx) === idx));
    const g = state.ccgFont.getIcon16x16(idx);
    const cv = $('icon-zoom-canvas');
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#f6f5f0';
    ctx.fillRect(0, 0, 160, 160);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        ctx.fillStyle = WqxCcg.WqxCcgFont.getPixel(g, x, y) ? '#186446' : '#e7e5dc';
        ctx.fillRect(x * 10 + 1, y * 10 + 1, 8, 8);
      }
    }
    const gbk = WqxCcg.WqxCcgFont.iconIndexToGbkCode(idx).toString(16).toUpperCase().padStart(4, '0');
    const off = (WqxCcg.SECTIONS.ICON_16X16.off + idx * 32).toString(16).toUpperCase();
    $('icon-meta').textContent = `图标 #${idx} · GBK 0x${gbk} · CCG 偏移 0x${off}`;
    const hex = Array.from(g.bytes)
      .map((b) => '0x' + b.toString(16).padStart(2, '0'))
      .join(', ');
    $('icon-hex').textContent = `// 16x16 Icon #${idx} (GBK 0x${gbk})\nconst uint8_t icon_${idx}[32] = {\n  ${hex}\n};`;
  }

  $('icon-jump').addEventListener('change', (e) => {
    const v = parseInt(e.target.value, 10);
    if (!isNaN(v) && v >= 0 && v < 570) {
      inspectIcon(v);
      const cell = document.querySelector(`.icon-cell[data-idx="${v}"]`);
      if (cell) cell.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  });

  $('btn-exp-gbk16').addEventListener('click', () => {
    const res = state.ccgFont.exportLinearGbkFont(16);
    downloadBlob(res.bytes, 'WQX_GBK_16x16.bin');
    showToast(`已导出 GBK 16×16 字库（${res.populated} 字）`);
  });

  $('btn-exp-gbk12').addEventListener('click', () => {
    const res = state.ccgFont.exportLinearGbkFont(12);
    downloadBlob(res.bytes, 'WQX_GBK_12x12.bin');
    showToast(`已导出 GBK 12×12 字库（${res.populated} 字）`);
  });

  $('btn-exp-asc16').addEventListener('click', () => {
    downloadBlob(state.ccgFont.exportAsciiFont(16), 'WQX_ASCII_8x16.bin');
  });

  $('btn-exp-asc12').addEventListener('click', () => {
    downloadBlob(state.ccgFont.exportAsciiFont(12), 'WQX_ASCII_6x12.bin');
  });

  $('btn-exp-icons-h').addEventListener('click', () => {
    downloadBlob(new TextEncoder().encode(state.ccgFont.exportIconsCHeader()), 'wqx_icons_16x16.h', 'text/plain');
  });

  $('btn-exp-icons-png').addEventListener('click', () => {
    const cols = 30;
    const rows = Math.ceil(570 / cols);
    const cell = 20;
    const cv = document.createElement('canvas');
    cv.width = cols * cell;
    cv.height = rows * cell;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = '#171614';
    for (let i = 0; i < 570; i++) {
      const g = state.ccgFont.getIcon16x16(i);
      const ox = (i % cols) * cell + 2;
      const oy = Math.floor(i / cols) * cell + 2;
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          if (WqxCcg.WqxCcgFont.getPixel(g, x, y)) ctx.fillRect(ox + x, oy + y, 1, 1);
        }
      }
    }
    cv.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'wqx_570_icons_16x16.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  });

  // ==================== TAB 3: NAND <-> DAT Converter ====================
  $('input-conv-nand').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const bytes = await readFileBytesMaybeGzip(file);
      const info = WqxNand.inspectNand(bytes);
      state.convNandBytes = info.valid ? bytes : null;
      state.convNandName = file.name.replace(/\.(nand|gz)$/gi, '');
      $('btn-do-nand2dat').disabled = !info.valid;
      $('conv-nand-info').textContent = info.valid
        ? [
            `文件：${file.name} (${bytes.length.toLocaleString()} B)`,
            `格式：${info.format === 'raw' ? '模拟器裸镜像 (16896×N)' : 'WqxFixer 备份 (16896×N+2)'}`,
            `总块数：${info.blockCount} 块 -> 输出 DAT：${info.outputSize.toLocaleString()} B`,
            `起始/结束逻辑块：${info.startBlock !== null ? '0x' + info.startBlock.toString(16).toUpperCase() : '未知'} ~ ${info.endBlock !== null ? '0x' + info.endBlock.toString(16).toUpperCase() : '未知'}`,
            `16-bit 块校验通过：${info.validChecksumBlocks} / ${info.checkedBlocks}（空块 ${info.blankBlocks}）`,
          ].join('\n')
        : `校验失败：${info.error}`;
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('btn-do-nand2dat').addEventListener('click', () => {
    if (!state.convNandBytes) return;
    const res = WqxNand.nandToData(state.convNandBytes);
    downloadBlob(res.data, `${state.convNandName || 'output'}.dat`);
    showToast(`已剥离校验并导出 .dat（${res.info.blockCount} 块）`);
  });

  $('input-conv-dat').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const valid = bytes.length > 0 && bytes.length % WqxNand.DATA_BLOCK_SIZE === 0;
    state.convDatBytes = valid ? bytes : null;
    state.convDatName = file.name.replace(/\.dat$/i, '');
    $('btn-do-dat2nand').disabled = !valid;
    $('conv-dat-info').textContent = valid
      ? `文件：${file.name}\n大小：${bytes.length.toLocaleString()} B（${bytes.length / WqxNand.DATA_BLOCK_SIZE} 个 16 KB 逻辑块）\n已就绪，可生成完整 ECC/XOR/块校验和 NAND 镜像。`
      : `文件大小不合法（${bytes.length.toLocaleString()} B），必须为 16,384 字节的整数倍。`;
  });

  $('btn-do-dat2nand').addEventListener('click', () => {
    if (!state.convDatBytes) return;
    const startBlock = parseInt($('conv-start-blk').value, 16);
    const versionByte = parseInt($('conv-ver-byte').value, 16);
    const format = $('conv-out-format').value;
    if (isNaN(startBlock) || startBlock < 0 || startBlock > 0x0fff) {
      showToast('起始逻辑块号须为 0000 ~ 0FFF 的十六进制数', true);
      return;
    }
    const res = WqxNand.dataToNand(state.convDatBytes, {
      startBlock,
      format,
      versionByte: isNaN(versionByte) ? 0x31 : versionByte,
    });
    downloadBlob(res.nand, `${state.convDatName || 'output'}.nand`);
    showToast(`已生成 ${res.blockCount} 块 .nand 镜像（${format}）`);
  });
