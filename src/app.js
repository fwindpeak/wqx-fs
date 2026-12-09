/**
 * 文曲星文件系统与字库工作台 - 纯前端交互控制器（零演示数据）
 */
(function () {
  const { WqxGbk, WqxNand, WqxFs, WqxCcg } = window;

  const state = {
    norBytes: null,
    norName: '',
    nandBytes: null,
    nandName: '',
    fs: null,
    dirStack: [{ id: 0, name: '/' }],
    selectedEntry: null,
    selectedBytes: null,
    inspectorView: 'hex',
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
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function readFileBytesMaybeGzip(file) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (file.name.toLowerCase().endsWith('.gz') || (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('当前浏览器不支持原生 gzip 解压，请先解压 .gz 后再加载');
      }
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      const decompressed = await new Response(stream).arrayBuffer();
      return new Uint8Array(decompressed);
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
      lines.push(`\n... 已截断显示前 ${maxLen} 字节（完整大小 ${bytes.length.toLocaleString()} 字节，点击右上角导出完整文件）`);
    }
    return lines.join('\n');
  }

  // ==================== Tabs ====================
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`panel-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // ==================== TAB 1: Filesystem ====================
  function tryMount() {
    if (!state.norBytes || !state.nandBytes) return;
    try {
      state.fs = new WqxFs.WqxFileSystem(state.norBytes, state.nandBytes);
      state.dirStack = [{ id: 0, name: '/' }];
      state.selectedEntry = null;
      state.selectedBytes = null;
      $('fs-empty').classList.add('hidden');
      $('fs-loaded').classList.remove('hidden');
      $('btn-export-nor').disabled = false;
      $('btn-export-nand').disabled = false;
      const hasCcg = !!state.fs.findByPath('/sysdir/CCG.BIN');
      $('btn-load-ccg').disabled = !hasCcg;
      renderFsStats();
      renderDirectory();
      renderInspector();
      showToast(`挂载成功：${state.fs.signature}（${state.fs.inodes.size} 个活跃 Inode）`);
    } catch (err) {
      state.fs = null;
      showToast(`挂载失败：${err.message}`, true);
    }
  }

  $('input-nor').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      state.norBytes = await readFileBytesMaybeGzip(file);
      state.norName = file.name.replace(/\.gz$/i, '');
      const lbl = $('label-nor');
      lbl.textContent = `${state.norName} (${formatSize(state.norBytes.length)})`;
      lbl.className = 'file-status ok';
      tryMount();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('input-nand').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      state.nandBytes = await readFileBytesMaybeGzip(file);
      state.nandName = file.name.replace(/\.gz$/i, '');
      const lbl = $('label-nand');
      lbl.textContent = `${state.nandName} (${formatSize(state.nandBytes.length)})`;
      lbl.className = 'file-status ok';
      tryMount();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  function renderFsStats() {
    if (!state.fs) return;
    const s = state.fs.getStats();
    const items = [
      ['机型签名', s.signature],
      ['NOR 扇区 / 超级块', `${s.sectorSize / 1024}KB · Bank ${s.sbBank} +0x${s.sbBankOff.toString(16)}`],
      ['用户区起始块', `0x${s.userStart.toString(16).toUpperCase()}`],
      ['活跃 Inode', `${s.activeInodes}（${s.dirCount} 目录 / ${s.fileCount} 文件）`],
      ['用户区可用空间', `${formatSize(s.userFreeBytes)}（${s.userFreeBlocks} / ${s.userTotalBlocks} 块）`],
      ['修改状态', s.dirty ? '已修改（待导出）' : '只读同步', s.dirty ? 'dirty' : ''],
    ];
    $('fs-stats').innerHTML = items
      .map(
        ([k, v, cls]) =>
          `<div class="stat-item"><div class="stat-label">${k}</div><div class="stat-val ${cls || ''}">${v}</div></div>`
      )
      .join('');
  }

  function renderBreadcrumb() {
    const el = $('breadcrumb');
    el.innerHTML = '';
    state.dirStack.forEach((node, idx) => {
      const btn = document.createElement('button');
      btn.className = 'crumb';
      btn.textContent = node.name;
      btn.addEventListener('click', () => {
        state.dirStack = state.dirStack.slice(0, idx + 1);
        state.selectedEntry = null;
        state.selectedBytes = null;
        renderDirectory();
        renderInspector();
      });
      el.appendChild(btn);
      if (idx < state.dirStack.length - 1) {
        const sep = document.createElement('span');
        sep.textContent = '/';
        sep.style.color = 'var(--muted)';
        el.appendChild(sep);
      }
    });
  }

  function renderDirectory() {
    if (!state.fs) return;
    renderBreadcrumb();
    const cur = state.dirStack[state.dirStack.length - 1];
    const entries = state.fs.listDirectory(cur.id);
    const tbody = $('file-tbody');
    tbody.innerHTML = '';

    if (entries.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:24px;">当前目录为空</td></tr>';
      return;
    }

    for (const item of entries) {
      const tr = document.createElement('tr');
      if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
        tr.classList.add('selected');
      }
      const badge = item.isDir
        ? '<span class="badge dir">DIR</span>'
        : item.isSystem
        ? '<span class="badge sys">SYS</span>'
        : '<span class="badge file">FILE</span>';

      tr.innerHTML = `
        <td><span class="entry-name">${item.isDir ? '📁' : '📄'} ${escapeHtml(item.name)}</span></td>
        <td>${badge}</td>
        <td class="num">${item.isDir ? '-' : formatSize(item.size)}</td>
        <td class="num">${item.blocks}</td>
        <td class="num">#${item.inodeId}</td>
        <td>
          <div class="row-actions">
            ${!item.isDir ? '<button class="btn secondary small act-exp">导出</button>' : ''}
            ${!item.isSystem ? '<button class="btn danger small act-del">删除</button>' : ''}
          </div>
        </td>
      `;

      tr.querySelector('.entry-name').addEventListener('click', () => {
        if (item.isDir) {
          state.dirStack.push({ id: item.inodeId, name: item.name });
          state.selectedEntry = null;
          state.selectedBytes = null;
          renderDirectory();
          renderInspector();
        } else {
          selectFile(item);
        }
      });

      const expBtn = tr.querySelector('.act-exp');
      if (expBtn) {
        expBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const data = state.fs.readFile(item.inodeId);
          downloadBlob(data, item.name);
        });
      }

      const delBtn = tr.querySelector('.act-del');
      if (delBtn) {
        delBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (!confirm(`确定删除 "${item.name}" 吗？`)) return;
          try {
            state.fs.deleteEntry(cur.id, item.inodeId);
            if (state.selectedEntry && state.selectedEntry.inodeId === item.inodeId) {
              state.selectedEntry = null;
              state.selectedBytes = null;
            }
            renderFsStats();
            renderDirectory();
            renderInspector();
            showToast(`已删除：${item.name}`);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      tbody.appendChild(tr);
    }
  }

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
    const expBtn = $('btn-export-selected');

    if (!state.selectedEntry || !state.selectedBytes) {
      title.textContent = '文件预览';
      meta.textContent = '点击左侧文件查看内容与十六进制数据';
      body.textContent = '';
      expBtn.disabled = true;
      return;
    }
    const e = state.selectedEntry;
    title.textContent = e.name;
    meta.textContent = `Inode #${e.inodeId} · ${e.size.toLocaleString()} B · ${e.blocks} 块 · mode 0x${e.mode.toString(16).toUpperCase()}`;
    expBtn.disabled = false;
    if (state.inspectorView === 'hex') {
      body.textContent = formatHexDump(state.selectedBytes);
    } else {
      body.textContent = WqxGbk.decodeGbk(state.selectedBytes.subarray(0, Math.min(state.selectedBytes.length, 65536)));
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

  $('btn-export-selected').addEventListener('click', () => {
    if (state.selectedEntry && state.selectedBytes) {
      downloadBlob(state.selectedBytes, state.selectedEntry.name);
    }
  });

  $('input-import-file').addEventListener('change', async (e) => {
    if (!state.fs) return;
    const files = Array.from(e.target.files);
    e.target.value = '';
    if (files.length === 0) return;
    const cur = state.dirStack[state.dirStack.length - 1];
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
      renderFsStats();
      renderDirectory();
      showToast(`成功导入 ${ok} 个文件到 ${cur.name}`);
    }
  });

  $('btn-mkdir').addEventListener('click', () => {
    if (!state.fs) return;
    const name = prompt('请输入新文件夹名称（GBK 编码不超过 14 字节）：');
    if (!name || !name.trim()) return;
    const cur = state.dirStack[state.dirStack.length - 1];
    try {
      state.fs.createDirectory(cur.id, name.trim());
      renderFsStats();
      renderDirectory();
      showToast(`已新建目录：${name.trim()}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('btn-export-nor').addEventListener('click', () => {
    if (!state.fs) return;
    downloadBlob(state.fs.nor, state.norName || 'modified.nor');
    showToast('已导出修改后的 .nor 镜像');
  });

  $('btn-export-nand').addEventListener('click', () => {
    if (!state.fs) return;
    downloadBlob(state.fs.nand, state.nandName || 'modified.nand');
    showToast('已导出修改后的 .nand 镜像');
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
    document.querySelector('.tab[data-tab="font"]').click();
  });

  // ==================== TAB 2: CCG Font & Icons ====================
  function loadCcgBytes(bytes, labelText) {
    try {
      state.ccgFont = new WqxCcg.WqxCcgFont(bytes);
      const lbl = $('label-ccg');
      lbl.textContent = `${labelText} (${bytes.length.toLocaleString()} B)`;
      lbl.className = 'file-status ok';
      $('font-empty').classList.add('hidden');
      $('font-loaded').classList.remove('hidden');
      ['btn-exp-gbk16', 'btn-exp-gbk12', 'btn-exp-asc16', 'btn-exp-asc12', 'btn-exp-icons-h', 'btn-exp-icons-png'].forEach(
        (id) => ($(id).disabled = false)
      );
      renderTextPreview();
      renderIconGrid();
      inspectIcon(0);
      showToast('CCG.BIN 字库加载成功');
    } catch (err) {
      showToast(`CCG.BIN 解析失败：${err.message}`, true);
    }
  }

  $('input-ccg').addEventListener('change', async (e) => {
    const file = e.target.files[0];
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
    const bg = theme === 'lcd' ? '#9bbc0f' : '#0f141b';
    const fg = theme === 'lcd' ? '#0f380f' : '#e6edf3';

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
      ctx.fillStyle = '#0f141b';
      ctx.fillRect(0, 0, 32, 32);
      ctx.fillStyle = '#6ee7b7';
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
    ctx.fillStyle = '#0f141b';
    ctx.fillRect(0, 0, 160, 160);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        ctx.fillStyle = WqxCcg.WqxCcgFont.getPixel(g, x, y) ? '#34d399' : '#1b2430';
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
    showToast(`已导出 GBK 16×16 字库（含 ${res.populated} 字与 570 图标）`);
  });

  $('btn-exp-gbk12').addEventListener('click', () => {
    const res = state.ccgFont.exportLinearGbkFont(12);
    downloadBlob(res.bytes, 'WQX_GBK_12x12.bin');
    showToast(`已导出 GBK 12×12 紧凑字库（含 ${res.populated} 字）`);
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
    ctx.fillStyle = '#0f141b';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = '#e6edf3';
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
            `总块数：${info.blockCount} 块 -> 输出 DAT 大小：${info.outputSize.toLocaleString()} B`,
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

  function escapeHtml(str) {
    return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }
})();
