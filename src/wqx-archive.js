/**
 * 文曲星固件容器、压缩包（ZIP / GZIP / .lavadevice）与模拟器格式适配模块
 * 参考 NC2000-wasm (nor.cpp / nand.cpp / comm.cpp / lavadevice.ts)
 * 零外部依赖，兼容浏览器与 Node.js
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./wqx-nand'));
  } else {
    root.WqxArchive = factory(root.WqxNand);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WqxNand) {
  const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;
  const nodeZlib = isNode && typeof require === 'function' ? require(['node', 'zlib'].join(':')) : null;

  const SIG_LOCAL_FILE_HEADER = 0x04034b50;
  const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
  const SIG_EOCD = 0x06054b50;
  const NAND0_SIZE = 64 * 528; // 33,792 bytes (Chip Block 0..1)

  const utf8Decoder = new TextDecoder('utf-8');
  const utf8Encoder = new TextEncoder();

  // ==================== CRC-32 ====================
  const CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC32_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  // ==================== GZIP / Deflate ====================
  function isGzipBuffer(bytes) {
    return bytes && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  }

  function isZipBuffer(bytes) {
    return bytes && bytes.length >= 4 &&
      bytes[0] === 0x50 && bytes[1] === 0x4b &&
      (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
  }

  async function gunzip(bytes) {
    if (nodeZlib) {
      return new Uint8Array(nodeZlib.gunzipSync(bytes));
    }
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持原生 gzip 解压，请先解压后再导入');
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function gzip(bytes) {
    if (nodeZlib) {
      return new Uint8Array(nodeZlib.gzipSync(bytes));
    }
    if (typeof CompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持原生 gzip 压缩');
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function inflateRaw(bytes) {
    if (nodeZlib) {
      return new Uint8Array(nodeZlib.inflateRawSync(bytes));
    }
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持原生 deflate-raw 解压');
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function deflateRaw(bytes) {
    if (nodeZlib) {
      return new Uint8Array(nodeZlib.deflateRawSync(bytes));
    }
    if (typeof CompressionStream === 'undefined') {
      return null;
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // ==================== ZIP Reader ====================
  function findEocdOffset(view) {
    const minOffset = Math.max(0, view.byteLength - 22 - 65535);
    for (let offset = view.byteLength - 22; offset >= minOffset; offset--) {
      if (view.getUint32(offset, true) === SIG_EOCD) {
        const commentLen = view.getUint16(offset + 20, true);
        if (offset + 22 + commentLen === view.byteLength) {
          return offset;
        }
      }
    }
    return -1;
  }

  async function readZip(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocdOffset = findEocdOffset(view);
    if (eocdOffset < 0) {
      throw new Error('无效的 ZIP / .lavadevice 压缩包（未找到中央目录尾）');
    }

    const entryCount = view.getUint16(eocdOffset + 10, true);
    const centralDirSize = view.getUint32(eocdOffset + 12, true);
    const centralDirOffset = view.getUint32(eocdOffset + 16, true);
    const centralDirEnd = centralDirOffset + centralDirSize;
    if (centralDirEnd > bytes.byteLength) {
      throw new Error('ZIP 中央目录越界');
    }

    const entries = [];
    let offset = centralDirOffset;
    for (let i = 0; i < entryCount && offset + 46 <= centralDirEnd; i++) {
      if (view.getUint32(offset, true) !== SIG_CENTRAL_DIR_HEADER) {
        throw new Error('ZIP 目录项签名错误');
      }
      const compressionMethod = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const uncompressedSize = view.getUint32(offset + 24, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);
      const name = utf8Decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
      offset += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith('/')) continue;

      const lh = localHeaderOffset;
      if (lh + 30 > bytes.byteLength || view.getUint32(lh, true) !== SIG_LOCAL_FILE_HEADER) {
        throw new Error(`ZIP 条目本地头损坏：${name}`);
      }
      const lhNameLen = view.getUint16(lh + 26, true);
      const lhExtraLen = view.getUint16(lh + 28, true);
      const dataStart = lh + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.byteLength) {
        throw new Error(`ZIP 条目数据截断：${name}`);
      }
      const slice = bytes.subarray(dataStart, dataEnd);
      let content;
      if (compressionMethod === 0) {
        content = new Uint8Array(slice.byteLength);
        content.set(slice);
      } else if (compressionMethod === 8) {
        content = await inflateRaw(slice);
      } else {
        throw new Error(`不支持的 ZIP 压缩算法 (${compressionMethod})：${name}`);
      }

      entries.push({
        name,
        bytes: content,
        uncompressedSize,
        compressionMethod,
      });
    }
    return entries;
  }

  // ==================== ZIP Writer ====================
  /**
   * 创建标准 ZIP 归档（支持 UTF-8 文件名；compress=true 时尝试 Deflate，否则 Store）
   * @param {Array<{name: string, bytes: Uint8Array}>} files
   * @param {{compress?: boolean}} options
   */
  async function createZip(files, options = {}) {
    const useCompress = options.compress === true;
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const file of files) {
      const nameBytes = utf8Encoder.encode(file.name);
      const raw = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
      const crc = crc32(raw);

      let method = 0;
      let payload = raw;
      if (useCompress && raw.length > 64) {
        const deflated = await deflateRaw(raw);
        if (deflated && deflated.length < raw.length) {
          method = 8;
          payload = deflated;
        }
      }

      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, SIG_LOCAL_FILE_HEADER, true);
      lv.setUint16(4, 20, true); // version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lv.setUint16(8, method, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, payload.length, true);
      lv.setUint32(22, raw.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, payload);

      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, SIG_CENTRAL_DIR_HEADER, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, method, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, payload.length, true);
      cv.setUint32(24, raw.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + payload.length;
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;
    for (const part of centralParts) centralDirSize += part.length;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, SIG_EOCD, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralDirSize, true);
    ev.setUint32(16, centralDirOffset, true);
    ev.setUint16(20, 0, true);

    const totalLen = centralDirOffset + centralDirSize + 22;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const p of localParts) {
      out.set(p, pos);
      pos += p.length;
    }
    for (const p of centralParts) {
      out.set(p, pos);
      pos += p.length;
    }
    out.set(eocd, pos);
    return out;
  }

  // ==================== Emulator NOR Format Helpers ====================
  /**
   * 32KB Bank 内前后 16KB 半页交换（对应 NC2000-wasm/comm.cpp ProcessBinaryRev）
   * PHYSICAL_ORDER <-> WQX2KUTIL 互为逆变换
   */
  function swapNorHalfBanks(src, startOffset = 0) {
    const out = new Uint8Array(src.length);
    if (startOffset > 0) {
      out.set(src.subarray(0, startOffset), 0);
    }
    for (let off = startOffset; off + 0x8000 <= src.length; off += 0x8000) {
      out.set(src.subarray(off, off + 0x4000), off + 0x4000);
      out.set(src.subarray(off + 0x4000, off + 0x8000), off);
    }
    const rem = (src.length - startOffset) % 0x8000;
    if (rem > 0) {
      out.set(src.subarray(src.length - rem), src.length - rem);
    }
    return out;
  }

  function findSuperblockOffset(nor) {
    for (let off = 0; off + 0x20 <= nor.length; off += 0x800) {
      if (nor[off] === 0x67 && nor[off + 1] === 0x67 && nor[off + 2] === 0x76 && nor[off + 3] === 0x20) {
        return off;
      }
    }
    return -1;
  }

  function superblockMatchesRingTable(nor, sbOff) {
    if (sbOff < 0 || sbOff + 0x230 > nor.length) return false;
    const sbBank = Math.floor(sbOff / 0x8000);
    const sbBankOff = sbOff % 0x8000;
    for (let i = 0; i < 5; i++) {
      const bank = nor[sbOff + 0x220 + i];
      const cpuAddr = nor[sbOff + 0x225 + i * 2] | (nor[sbOff + 0x226 + i * 2] << 8);
      if (bank !== sbBank) continue;
      const expectedBankOff = cpuAddr >= 0x8000 ? (cpuAddr - 0x8000) : cpuAddr;
      if (expectedBankOff === sbBankOff) return true;
    }
    return false;
  }

  /**
   * 自动检测并归一化模拟器 NOR 格式为物理线性顺序（PHYSICAL_ORDER）
   * 支持：
   * - physical: NC2000-wasm 标准物理顺序（32KB 线性）
   * - wqx2kutil: wqx2kutil / 经典模拟器半页交换顺序（每 32KB Bank 前后 16KB 互换）
   * - tc1000_lee: Lee 短格式 TC1000（Bank 0 线性，Bank 1..31 半页交换）
   */
  function detectAndNormalizeNor(rawNor) {
    const src = rawNor instanceof Uint8Array ? rawNor : new Uint8Array(rawNor);

    // 1. 检测 TC1000 Lee 嵌入式格式（NC2000-wasm/nor.cpp line 81，仅限 TC1000 系列）
    if (src.length >= 0x8002 && src[0x8000] === 0x60 && src[0x8001] === 0xea) {
      const normalized = swapNorHalfBanks(src, 0x8000);
      const sb = findSuperblockOffset(normalized);
      if (sb >= 0) {
        const sig = String.fromCharCode(...normalized.subarray(sb, sb + 9)).toLowerCase();
        if (sig.startsWith('ggv tc100')) {
          return { nor: normalized, norFormat: 'tc1000_lee', label: 'TC1000 Lee 格式 (Bank 1..31 半页交换)' };
        }
      }
    }

    // 2. 检测 PHYSICAL_ORDER 与 WQX2KUTIL
    const linearSb = findSuperblockOffset(src);
    if (linearSb >= 0 && superblockMatchesRingTable(src, linearSb)) {
      return { nor: new Uint8Array(src), norFormat: 'physical', label: 'PHYSICAL_ORDER (NC2000-wasm 标准)' };
    }

    const swapped = swapNorHalfBanks(src, 0);
    const swappedSb = findSuperblockOffset(swapped);
    if (swappedSb >= 0 && superblockMatchesRingTable(swapped, swappedSb)) {
      return { nor: swapped, norFormat: 'wqx2kutil', label: 'WQX2KUTIL (模拟器半页交换)' };
    }

    // 回退：若线性顺序存在合法超级块则按 physical 处理
    if (linearSb >= 0) {
      return { nor: new Uint8Array(src), norFormat: 'physical', label: 'PHYSICAL_ORDER (NC2000-wasm 标准)' };
    }
    if (swappedSb >= 0) {
      return { nor: swapped, norFormat: 'wqx2kutil', label: 'WQX2KUTIL (模拟器半页交换)' };
    }

    return { nor: new Uint8Array(src), norFormat: 'physical', label: 'PHYSICAL_ORDER (默认)' };
  }

  function encodeNorForFormat(linearNor, targetFormat) {
    if (targetFormat === 'wqx2kutil') {
      return swapNorHalfBanks(linearNor, 0);
    }
    if (targetFormat === 'tc1000_lee') {
      return swapNorHalfBanks(linearNor, 0x8000);
    }
    return new Uint8Array(linearNor);
  }

  // ==================== Emulator NAND Format Helpers ====================
  function hasNand0MagicAt0x210(bytes) {
    return bytes && bytes.length >= NAND0_SIZE + WqxNand.NAND_BLOCK_SIZE &&
      bytes[0x210] === 0x67 && bytes[0x211] === 0x67 &&
      bytes[0x212] === 0x76 && bytes[0x213] === 0x20;
  }

  /**
   * 归一化 NAND 镜像：
   * - 若是包含前 2 块 (nand0 = 33,792 B) 的整片模拟器镜像（offset 0x210 为 "ggv "），
   *   拆分为 nand0 (前 33,792 B) 与主 nand (从 Chip Block 2 起)，导出时可还原整片格式
   * - 若是 WqxFixer (+2B) 格式，保留末尾 2 字节 trailer
   */
  function normalizeNandImage(rawNand) {
    const src = rawNand instanceof Uint8Array ? rawNand : new Uint8Array(rawNand);
    if (hasNand0MagicAt0x210(src)) {
      const extractedNand0 = src.slice(0, NAND0_SIZE);
      const mainNand = src.slice(NAND0_SIZE);
      return {
        nand: mainNand,
        nand0: extractedNand0,
        nandLayout: 'full_chip',
        trailer: null,
      };
    }
    const fmt = WqxNand.detectNandFormat(src.length);
    if (fmt === 'wqxfixer') {
      return {
        nand: new Uint8Array(src),
        nand0: null,
        nandLayout: 'wqxfixer',
        trailer: src.slice(src.length - 2),
      };
    }
    return {
      nand: new Uint8Array(src),
      nand0: null,
      nandLayout: 'raw',
      trailer: null,
    };
  }

  function encodeNandForLayout(mainNand, nandLayout, nand0Bytes) {
    if (nandLayout === 'full_chip') {
      const prefix = nand0Bytes && nand0Bytes.length === NAND0_SIZE
        ? nand0Bytes
        : synthesizeNand0('ggv nc2000');
      const out = new Uint8Array(NAND0_SIZE + mainNand.length);
      out.set(prefix, 0);
      out.set(mainNand, NAND0_SIZE);
      return out;
    }
    return new Uint8Array(mainNand);
  }

  /**
   * 参照 NC2000-wasm/nand.cpp (lines 74-112) 合成标准 33,792 B 的 .nand0 引导块
   */
  function synthesizeNand0(signature = 'ggv nc2000') {
    const out = new Uint8Array(NAND0_SIZE);
    out.fill(0xff);
    const sig = (signature || 'ggv nc2000').trim();
    const magic = sig.includes('nc2010') ? 'ggv nc2010\n'
      : sig.includes('tc1001') ? 'ggv tc1001\n'
      : sig.includes('tc808') ? 'ggv tc808\n'
      : sig.includes('tc1000') ? 'ggv tc1000'
      : sig.includes('nc3000') ? 'ggv nc3000'
      : 'ggv nc2000';
    for (let i = 0; i < magic.length; i++) {
      out[0x210 + i] = magic.charCodeAt(i) & 0xff;
    }
    return out;
  }

  // ==================== Unified Bundle / Multi-file Importer ====================
  function classifyFileRole(filename, bytes) {
    const lower = filename.toLowerCase().replace(/\.gz$/i, '');
    if (lower.endsWith('.nand0') || lower.endsWith('/nand0.bin') || lower === 'nand0.bin') return 'nand0';
    if (lower.endsWith('.page12') || lower.endsWith('.tc800-page12') || lower.endsWith('/page12.bin') || lower === 'page12.bin') return 'page12';
    if (lower.endsWith('.nor') || lower.endsWith('/nor.bin') || lower === 'nor.bin') return 'nor';
    if (lower.endsWith('.nand') || lower.endsWith('/nand.bin') || lower === 'nand.bin') return 'nand';
    if (lower.endsWith('.rom') || lower.endsWith('/rom.bin') || lower === 'rom.bin') return 'rom';
    if (lower === 'ccg.bin' || lower.endsWith('/ccg.bin')) return 'ccg';
    // 按大小启发式判定 .bin 文件
    if (bytes) {
      if (bytes.length === NAND0_SIZE) return 'nand0';
      if (bytes.length === 524288 || bytes.length === 1048576) return 'nor';
      if (bytes.length >= 16896 * 64 && WqxNand.detectNandFormat(bytes.length)) return 'nand';
    }
    return 'other';
  }

  /**
   * 解析一次性拖入/选择的多文件或压缩包（.nor / .nand / .nand0 / .gz / .zip / .lavadevice）
   * @param {Array<{name: string, bytes: Uint8Array}>} inputFiles
   */
  async function parseFirmwareBundle(inputFiles) {
    const result = {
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
      extraArchiveEntries: [], // 保留 .lavadevice/.zip 中的 info.plist、firmware.json 等其他条目
      warnings: [],
    };

    const expanded = [];
    for (const f of inputFiles) {
      const lower = f.name.toLowerCase();
      if (lower.endsWith('.zip') || lower.endsWith('.lavadevice') || isZipBuffer(f.bytes)) {
        result.sourceArchiveName = f.name;
        result.sourceArchiveType = lower.endsWith('.lavadevice') ? 'lavadevice' : 'zip';
        const zipEntries = await readZip(f.bytes);
        // 在 .lavadevice 中，若有 user*.nand 优先使用
        const hasUserNand = zipEntries.some((e) => {
          const p = e.name.toLowerCase();
          return p.includes('user') && p.endsWith('.nand');
        });
        for (const ze of zipEntries) {
          let zBytes = ze.bytes;
          let zName = ze.name;
          if (zName.toLowerCase().endsWith('.gz') || isGzipBuffer(zBytes)) {
            zBytes = await gunzip(zBytes);
            zName = zName.replace(/\.gz$/i, '');
          }
          const role = classifyFileRole(zName, zBytes);
          if (role === 'nand' && hasUserNand && !(zName.toLowerCase().includes('user') && zName.toLowerCase().endsWith('.nand'))) {
            result.extraArchiveEntries.push({ name: ze.name, bytes: ze.bytes });
            continue;
          }
          expanded.push({ name: zName, rawEntryName: ze.name, bytes: zBytes, fromArchive: true });
        }
      } else {
        let bytes = f.bytes;
        let name = f.name;
        if (lower.endsWith('.gz') || isGzipBuffer(bytes)) {
          bytes = await gunzip(bytes);
          name = name.replace(/\.gz$/i, '');
        }
        expanded.push({ name, rawEntryName: f.name, bytes, fromArchive: false });
      }
    }

    for (const item of expanded) {
      const role = classifyFileRole(item.name, item.bytes);
      const baseName = item.name.split('/').pop();
      if (role === 'nor' && !result.norBytes) {
        result.norBytes = item.bytes;
        result.norName = baseName;
        if (item.fromArchive) result.archiveNorEntryPath = item.rawEntryName;
      } else if (role === 'nand' && !result.nandBytes) {
        result.nandBytes = item.bytes;
        result.nandName = baseName;
        if (item.fromArchive) result.archiveNandEntryPath = item.rawEntryName;
      } else if (role === 'nand0' && !result.nand0Bytes) {
        result.nand0Bytes = item.bytes;
        result.nand0Name = baseName;
        if (item.fromArchive) result.archiveNand0EntryPath = item.rawEntryName;
      } else if (item.fromArchive) {
        result.extraArchiveEntries.push({ name: item.rawEntryName, bytes: item.bytes });
      } else {
        result.warnings.push(`已忽略未识别的文件：${item.name}`);
      }
    }

    return result;
  }

  return {
    NAND0_SIZE,
    crc32,
    isGzipBuffer,
    isZipBuffer,
    gunzip,
    gzip,
    readZip,
    createZip,
    swapNorHalfBanks,
    detectAndNormalizeNor,
    encodeNorForFormat,
    normalizeNandImage,
    encodeNandForLayout,
    synthesizeNand0,
    parseFirmwareBundle,
  };
});
