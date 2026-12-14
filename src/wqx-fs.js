/**
 * 文曲星跨机型文件系统核心引擎（NC2000 / FC42 / NC2600 / NC3000 / TC1000）
 * 支持：
 * - 自动识别 512KB (2KB 扇区) 与 1024KB (4KB 扇区) NOR Flash 超级块与活跃 0xA8A8 Inode 扇区
 * - 自动建立系统区 LBN 映射，区分系统区 (chipBlk < userStart) 与用户区 (chipBlk - 2)
 * - 完整解析目录树、直连块与单级间接块文件
 * - Copy-on-Write 安全写回：导入文件、新建文件夹、删除文件/空目录，同步维护 NOR 位图、Inode 与 NAND ECC/XOR/16-bit 块校验和
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./gbk-codec'), require('./wqx-nand'), require('./wqx-archive'));
  } else {
    root.WqxFs = factory(root.WqxGbk, root.WqxNand, root.WqxArchive);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WqxGbk, WqxNand, WqxArchive) {
  function readU16(buf, off) {
    return buf[off] | (buf[off + 1] << 8);
  }

  function writeU16(buf, off, val) {
    buf[off] = val & 0xff;
    buf[off + 1] = (val >> 8) & 0xff;
  }

  class WqxFileSystem {
    constructor(norBytes, nandBytes, options = {}) {
      if (!norBytes || !nandBytes) {
        throw new Error('必须同时提供 .nor 与 .nand 镜像数据');
      }
      // 自动识别并归一化模拟器 NOR（PHYSICAL_ORDER / WQX2KUTIL / TC1000_LEE）与 NAND（raw / wqxfixer / full_chip）
      if (WqxArchive && typeof WqxArchive.detectAndNormalizeNor === 'function') {
        const normNor = WqxArchive.detectAndNormalizeNor(norBytes);
        this.nor = normNor.nor;
        this.norFormat = normNor.norFormat;
        this.norFormatLabel = normNor.label;
      } else {
        this.nor = new Uint8Array(norBytes);
        this.norFormat = 'physical';
        this.norFormatLabel = 'PHYSICAL_ORDER';
      }

      if (WqxArchive && typeof WqxArchive.normalizeNandImage === 'function') {
        const normNand = WqxArchive.normalizeNandImage(nandBytes);
        this.nand = normNand.nand;
        this.nandLayout = normNand.nandLayout;
        this.nand0 = options.nand0 ? new Uint8Array(options.nand0) : normNand.nand0;
      } else {
        this.nand = new Uint8Array(nandBytes);
        this.nandLayout = 'raw';
        this.nand0 = options.nand0 ? new Uint8Array(options.nand0) : null;
      }

      this.dirty = false;
      this.mount();
    }

    exportNor(targetFormat) {
      const fmt = targetFormat || this.norFormat || 'physical';
      if (WqxArchive && typeof WqxArchive.encodeNorForFormat === 'function') {
        return WqxArchive.encodeNorForFormat(this.nor, fmt);
      }
      return new Uint8Array(this.nor);
    }

    exportNand(targetLayout) {
      const layout = targetLayout || this.nandLayout || 'raw';
      if (WqxArchive && typeof WqxArchive.encodeNandForLayout === 'function') {
        const nand0 = this.nand0 || WqxArchive.synthesizeNand0(this.signature);
        return WqxArchive.encodeNandForLayout(this.nand, layout, nand0);
      }
      return new Uint8Array(this.nand);
    }

    getNand0OrSynthesize() {
      if (this.nand0 && this.nand0.length === 64 * 528) {
        return new Uint8Array(this.nand0);
      }
      if (WqxArchive && typeof WqxArchive.synthesizeNand0 === 'function') {
        return WqxArchive.synthesizeNand0(this.signature);
      }
      return null;
    }

    mount() {
      const nor = this.nor;
      const nand = this.nand;
      this.nandFormat = WqxNand.detectNandFormat(nand.length);
      if (!this.nandFormat) {
        throw new Error(`NAND 镜像大小不合法（${nand.length} 字节），应为 16896×N 或 16896×N+2`);
      }
      this.totalNandBlocks = Math.floor(nand.length / WqxNand.NAND_BLOCK_SIZE);
      this.sectorSize = nor.length >= 1048576 ? 0x1000 : 0x0800;

      // 1. 按 2KB 步长扫描 Superblock ("ggv ")
      let sbOff = -1;
      for (let off = 0; off + 0x20 <= nor.length; off += 0x800) {
        if (nor[off] === 0x67 && nor[off + 1] === 0x67 && nor[off + 2] === 0x76 && nor[off + 3] === 0x20) {
          sbOff = off;
          break;
        }
      }
      if (sbOff < 0) {
        throw new Error('未在 NOR 镜像中找到有效的文曲星超级块签名 ("ggv ")');
      }
      this.sbOff = sbOff;
      this.sbBank = Math.floor(sbOff / 0x8000);
      this.sbBankOff = sbOff % 0x8000;
      this.signature = WqxGbk.decodeName14(nor, sbOff);
      this.userStart = readU16(nor, sbOff + 17);

      // 2. 定位 NOR 中的 NAND 块分配位图扇区（在 Superblock 所在 Bank 内，开头全 0x00 且非 A8A8）
      this.bitmapOff = this._locateBitmapSector();

      // 3. 建立系统区 LBN -> 物理块映射表
      this.lbnMap = new Map();
      for (let b = 0; b < this.totalNandBlocks; b++) {
        const oobOff = b * WqxNand.NAND_BLOCK_SIZE + WqxNand.PAGE_DATA_SIZE;
        if (nand[oobOff + 9] === 0xaa) {
          const lbn = readU16(nand, oobOff);
          if (lbn !== 0xffff) {
            this.lbnMap.set(lbn, b);
          }
        }
      }

      // 4. 扫描所有带 0xA8A8 标记的活跃 Inode 扇区
      this.inodeSectors = [];
      this.inodes = new Map();
      for (let off = 0; off + this.sectorSize <= nor.length; off += this.sectorSize) {
        if (nor[off + 30] !== 0xa8 || nor[off + 31] !== 0xa8) continue;
        this.inodeSectors.push(off);
        const slots = this.sectorSize / 32;
        for (let s = 0; s < slots; s++) {
          const eOff = off + s * 32;
          if (nor[eOff] === 0xff && nor[eOff + 1] === 0xff) continue;
          if (nor[eOff + 4] !== 0xc0) continue;
          const id = readU16(nor, eOff);
          const mode = readU16(nor, eOff + 2);
          const fullBlocks = readU16(nor, eOff + 14);
          const tailBytes = readU16(nor, eOff + 16);
          const ptrs = [
            readU16(nor, eOff + 18),
            readU16(nor, eOff + 20),
            readU16(nor, eOff + 22),
            readU16(nor, eOff + 24),
            readU16(nor, eOff + 26),
            readU16(nor, eOff + 28),
          ];
          this.inodes.set(id, {
            id,
            mode,
            state: nor[eOff + 4],
            ctime: Array.from(nor.subarray(eOff + 5, eOff + 8)),
            mtime: Array.from(nor.subarray(eOff + 8, eOff + 11)),
            fullBlocks,
            tailBytes,
            ptrs,
            norOffset: eOff,
          });
        }
      }

      if (!this.inodes.has(0)) {
        throw new Error(`未找到根目录 Inode 0（已发现 ${this.inodeSectors.length} 个 A8A8 扇区，${this.inodes.size} 个活跃 Inode）`);
      }
    }

    _locateBitmapSector() {
      const bankBase = this.sbBank * 0x8000;
      for (let boff = 0; boff < 0x8000; boff += this.sectorSize) {
        const off = bankBase + boff;
        if (off === this.sbOff) continue;
        if (this.nor[off + 30] === 0xa8 && this.nor[off + 31] === 0xa8) continue;
        // 位图前 16 字节通常全为 0x00（因为系统区前 128 块必被占用）
        let allZero16 = true;
        for (let i = 0; i < 16; i++) {
          if (this.nor[off + i] !== 0x00) {
            allZero16 = false;
            break;
          }
        }
        if (allZero16) return off;
      }
      return -1;
    }

    chipToPhysBlock(chipBlk) {
      if (chipBlk < this.userStart && this.lbnMap.has(chipBlk)) {
        return this.lbnMap.get(chipBlk);
      }
      return chipBlk - 2;
    }

    readChipBlock(chipBlk) {
      const pb = this.chipToPhysBlock(chipBlk);
      if (pb < 0 || pb >= this.totalNandBlocks) return null;
      return WqxNand.readPhysicalBlock(this.nand, pb);
    }

    writeChipBlock(chipBlk, data16k) {
      const pb = this.chipToPhysBlock(chipBlk);
      if (pb < 0 || pb >= this.totalNandBlocks) {
        throw new Error(`目标芯片块越界：chipBlk=0x${chipBlk.toString(16)} -> physBlk=${pb}`);
      }
      const isSys = chipBlk < this.userStart;
      WqxNand.writePhysicalBlock(this.nand, pb, data16k, isSys ? chipBlk : null, 0xff);
      this.dirty = true;
    }

    isBlockAllocated(chipBlk) {
      if (this.bitmapOff >= 0) {
        const byteIdx = chipBlk >> 3;
        const bitMask = 1 << (7 - (chipBlk & 7)); // MSB-first，实测 nc2000 290/290 吻合
        return (this.nor[this.bitmapOff + byteIdx] & bitMask) === 0;
      }
      // 无位图时回退：扫描所有活跃 Inode 占用块
      return this.getUsedBlocksSet().has(chipBlk);
    }

    setBlockAllocated(chipBlk, allocated) {
      if (this.bitmapOff < 0) return;
      const byteIdx = chipBlk >> 3;
      const bitMask = 1 << (7 - (chipBlk & 7));
      if (allocated) {
        this.nor[this.bitmapOff + byteIdx] &= ~bitMask;
      } else {
        this.nor[this.bitmapOff + byteIdx] |= bitMask;
      }
      this.dirty = true;
    }

    getUsedBlocksSet() {
      const used = new Set();
      for (const ino of this.inodes.values()) {
        for (let i = 0; i < 3; i++) {
          if (ino.ptrs[i] !== 0xffff) used.add(ino.ptrs[i]);
        }
        if (ino.ptrs[3] !== 0xffff) {
          used.add(ino.ptrs[3]);
          const ind = this.readChipBlock(ino.ptrs[3]);
          if (ind) {
            const totalBlks = this.getInodeBlockCount(ino);
            for (let i = 0; i < Math.max(0, totalBlks - 3); i++) {
              const b = readU16(ind, i * 2);
              if (b !== 0xffff) used.add(b);
            }
          }
        }
      }
      return used;
    }

    getInodeBlockCount(ino) {
      if (ino.fullBlocks === 0xffff) {
        let c = 0;
        for (let i = 0; i < 3; i++) {
          if (ino.ptrs[i] !== 0xffff) c++;
        }
        return c;
      }
      return ino.fullBlocks + (ino.tailBytes > 0 ? 1 : 0);
    }

    getInodeSize(ino) {
      if (ino.fullBlocks === 0xffff) {
        return this.getInodeBlockCount(ino) * WqxNand.DATA_BLOCK_SIZE;
      }
      return ino.fullBlocks * WqxNand.DATA_BLOCK_SIZE + ino.tailBytes;
    }

    getInodeDataBlocks(ino) {
      const totalBlks = this.getInodeBlockCount(ino);
      const list = [];
      for (let i = 0; i < Math.min(3, totalBlks); i++) {
        if (ino.ptrs[i] !== 0xffff) list.push(ino.ptrs[i]);
      }
      if (totalBlks > 3 && ino.ptrs[3] !== 0xffff) {
        const ind = this.readChipBlock(ino.ptrs[3]);
        if (ind) {
          for (let i = 0; i < totalBlks - 3; i++) {
            const b = readU16(ind, i * 2);
            if (b !== 0xffff) list.push(b);
          }
        }
      }
      return list;
    }

    isDirectory(ino) {
      if (!ino) return false;
      if (ino.id === 0) return true;
      return ino.mode === 0xbff7 || ino.mode === 0x80ba || ino.mode === 0xffff || ino.fullBlocks === 0xffff;
    }

    readFile(inoId) {
      const ino = this.inodes.get(inoId);
      if (!ino) throw new Error(`Inode ${inoId} 不存在`);
      const blks = this.getInodeDataBlocks(ino);
      const size = this.getInodeSize(ino);
      const out = new Uint8Array(blks.length * WqxNand.DATA_BLOCK_SIZE);
      for (let i = 0; i < blks.length; i++) {
        const data = this.readChipBlock(blks[i]);
        if (data) out.set(data, i * WqxNand.DATA_BLOCK_SIZE);
      }
      return ino.fullBlocks === 0xffff ? out : out.subarray(0, size);
    }

    listDirectory(dirInoId = 0, options = {}) {
      const ino = this.inodes.get(dirInoId);
      if (!ino || !this.isDirectory(ino)) {
        throw new Error(`Inode ${dirInoId} 不是目录`);
      }
      const sortBy = options.sortBy || 'raw';
      const dirsFirst = options.dirsFirst !== false;
      const raw = this.readFile(dirInoId);
      const entries = [];
      let orderIdx = 0;
      for (let off = 0; off + 16 <= raw.length; off += 16) {
        const eid = readU16(raw, off);
        if (eid === 0x0000 || eid === 0xffff) continue;
        const name = WqxGbk.decodeName14(raw, off + 2);
        if (!name || name === '.' || name === '..') continue;
        const target = this.inodes.get(eid);
        entries.push({
          inodeId: eid,
          name,
          isDir: target ? this.isDirectory(target) : false,
          size: target ? this.getInodeSize(target) : 0,
          mode: target ? target.mode : 0,
          blocks: target ? this.getInodeBlockCount(target) : 0,
          missing: !target,
          entryOffset: off,
          slotIndex: off / 16,
          rawOrder: orderIdx++,
          isSystem: target ? (target.ptrs[0] !== 0xffff && target.ptrs[0] < this.userStart) : false,
        });
      }
      if (sortBy === 'name-asc') {
        entries.sort((a, b) => {
          if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name, 'zh-CN');
        });
      } else if (sortBy === 'name-desc') {
        entries.sort((a, b) => {
          if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return b.name.localeCompare(a.name, 'zh-CN');
        });
      } else if (sortBy === 'size-desc') {
        entries.sort((a, b) => {
          if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return b.size - a.size || a.name.localeCompare(b.name, 'zh-CN');
        });
      } else if (sortBy === 'size-asc') {
        entries.sort((a, b) => {
          if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.size - b.size || a.name.localeCompare(b.name, 'zh-CN');
        });
      }
      return entries;
    }

    findByPath(pathStr) {
      const parts = pathStr.split('/').filter(Boolean);
      let curId = 0;
      for (const p of parts) {
        const list = this.listDirectory(curId);
        const hit = list.find((e) => e.name.toLowerCase() === p.toLowerCase());
        if (!hit) return null;
        curId = hit.inodeId;
      }
      return this.inodes.get(curId) || null;
    }

    getStats() {
      const maxChipBlk = this.totalNandBlocks + 1;
      let userTotal = 0;
      let userFree = 0;
      const usedSet = this.getUsedBlocksSet();
      for (let cb = this.userStart; cb <= maxChipBlk; cb++) {
        userTotal++;
        const alloc = this.bitmapOff >= 0 ? this.isBlockAllocated(cb) : usedSet.has(cb);
        if (!alloc) userFree++;
      }
      let fileCount = 0;
      let dirCount = 0;
      for (const ino of this.inodes.values()) {
        if (this.isDirectory(ino)) dirCount++;
        else fileCount++;
      }
      return {
        signature: this.signature,
        norSize: this.nor.length,
        norFormat: this.norFormat,
        norFormatLabel: this.norFormatLabel,
        nandSize: this.nand.length,
        nandFormat: this.nandFormat,
        nandLayout: this.nandLayout,
        hasNand0: Boolean(this.nand0),
        sectorSize: this.sectorSize,
        sbBank: this.sbBank,
        sbBankOff: this.sbBankOff,
        userStart: this.userStart,
        totalNandBlocks: this.totalNandBlocks,
        lbnMappedBlocks: this.lbnMap.size,
        inodeSectorCount: this.inodeSectors.length,
        activeInodes: this.inodes.size,
        fileCount,
        dirCount,
        userTotalBlocks: userTotal,
        userFreeBlocks: userFree,
        userFreeBytes: userFree * WqxNand.DATA_BLOCK_SIZE,
        userTotalBytes: userTotal * WqxNand.DATA_BLOCK_SIZE,
        bitmapLocated: this.bitmapOff >= 0,
        dirty: this.dirty,
      };
    }

    _allocUserBlocks(count) {
      const usedSet = this.getUsedBlocksSet();
      const maxChipBlk = this.totalNandBlocks + 1;
      const allocated = [];
      for (let cb = this.userStart; cb <= maxChipBlk && allocated.length < count; cb++) {
        const isUsed = (this.bitmapOff >= 0 && this.isBlockAllocated(cb)) || usedSet.has(cb);
        if (!isUsed) {
          allocated.push(cb);
        }
      }
      if (allocated.length < count) {
        throw new Error(`用户区剩余空间不足：需要 ${count} 块，仅剩 ${allocated.length} 块`);
      }
      for (const cb of allocated) {
        this.setBlockAllocated(cb, true);
      }
      return allocated;
    }

    _allocNewInodeId() {
      for (let id = 2; id < 0xfffe; id++) {
        if (!this.inodes.has(id)) return id;
      }
      throw new Error('没有可用的 Inode 编号');
    }

    _findFreeInodeSlot() {
      const slotsPerSector = this.sectorSize / 32;
      for (const secOff of this.inodeSectors) {
        for (let s = 1; s < slotsPerSector; s++) {
          const eOff = secOff + s * 32;
          let allFF = true;
          for (let i = 0; i < 32; i++) {
            if (this.nor[eOff + i] !== 0xff) {
              allFF = false;
              break;
            }
          }
          if (allFF) return eOff;
        }
      }
      throw new Error('NOR 活跃 Inode 扇区已满（无空闲 32B 槽位，需执行扇区回收）');
    }

    _writeInodeRecord(norOffset, { id, mode, state = 0xc0, fullBlocks, tailBytes, ptrs }) {
      const nor = this.nor;
      const isSlot0 = (norOffset % this.sectorSize) === 0;
      nor.fill(0xff, norOffset, norOffset + 32);
      writeU16(nor, norOffset + 0, id);
      writeU16(nor, norOffset + 2, mode);
      nor[norOffset + 4] = state;
      const now = new Date();
      const yr = Math.max(0, Math.min(255, now.getFullYear() - 1881));
      const mo = now.getMonth() + 1;
      const dy = now.getDate();
      nor[norOffset + 5] = yr;
      nor[norOffset + 6] = mo;
      nor[norOffset + 7] = dy;
      nor[norOffset + 8] = yr;
      nor[norOffset + 9] = mo;
      nor[norOffset + 10] = dy;
      writeU16(nor, norOffset + 14, fullBlocks);
      writeU16(nor, norOffset + 16, tailBytes);
      for (let i = 0; i < 6; i++) {
        writeU16(nor, norOffset + 18 + i * 2, ptrs[i] !== undefined ? ptrs[i] : 0xffff);
      }
      if (isSlot0) {
        nor[norOffset + 30] = 0xa8;
        nor[norOffset + 31] = 0xa8;
      }
      this.dirty = true;
    }

    _cowUpdateInode(oldIno, updates) {
      // 1. 将旧 Inode 状态从 0xC0 写为 0x40 (NOR 1->0)
      this.nor[oldIno.norOffset + 4] = 0x40;
      // 2. 在空闲槽位写入新版本 Inode
      const newOff = this._findFreeInodeSlot();
      const next = {
        id: oldIno.id,
        mode: updates.mode !== undefined ? updates.mode : oldIno.mode,
        state: 0xc0,
        fullBlocks: updates.fullBlocks !== undefined ? updates.fullBlocks : oldIno.fullBlocks,
        tailBytes: updates.tailBytes !== undefined ? updates.tailBytes : oldIno.tailBytes,
        ptrs: updates.ptrs !== undefined ? updates.ptrs : oldIno.ptrs.slice(),
      };
      this._writeInodeRecord(newOff, next);
      this.inodes.set(oldIno.id, { ...next, ctime: oldIno.ctime, mtime: oldIno.mtime, norOffset: newOff });
    }

    _appendDirEntry(dirInoId, childInoId, childName) {
      const dirIno = this.inodes.get(dirInoId);
      if (!dirIno || !this.isDirectory(dirIno)) throw new Error('目标父目录无效');
      const nameBytes = WqxGbk.encodeName14(childName);

      const dirBlks = this.getInodeDataBlocks(dirIno);
      // 1. 在现有目录块中寻找空闲或已删除槽位（跳过槽位 0，保留父目录索引）
      for (let bIdx = 0; bIdx < dirBlks.length; bIdx++) {
        const cb = dirBlks[bIdx];
        if (cb < this.userStart) continue; // 不直接改写系统区目录块
        const blkData = this.readChipBlock(cb);
        const startSlot = bIdx === 0 ? 1 : 0;
        for (let s = startSlot; s < WqxNand.DATA_BLOCK_SIZE / 16; s++) {
          const off = s * 16;
          const eid = readU16(blkData, off);
          if (eid === 0x0000 || eid === 0xffff) {
            writeU16(blkData, off, childInoId);
            blkData.set(nameBytes, off + 2);
            this.writeChipBlock(cb, blkData);
            return;
          }
        }
      }

      // 2. 现有目录块已满，分配新块追加到目录 Inode
      if (dirBlks.length >= 3) {
        throw new Error('当前目录已达到 3 块上限（3071 项），请放入子目录');
      }
      const [newDirBlk] = this._allocUserBlocks(1);
      const fresh = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
      fresh.fill(0xff);
      writeU16(fresh, 0, childInoId);
      fresh.set(nameBytes, 2);
      this.writeChipBlock(newDirBlk, fresh);

      const newPtrs = dirIno.ptrs.slice();
      newPtrs[dirBlks.length] = newDirBlk;
      const newFull = dirIno.fullBlocks === 0xffff ? 0xffff : dirBlks.length + 1;
      this._cowUpdateInode(dirIno, { fullBlocks: newFull, ptrs: newPtrs });
    }

    /**
     * 向指定目录导入文件（若同名文件已存在则先覆盖删除）
     */
    importFile(dirInoId, filename, fileBytes) {
      const dirIno = this.inodes.get(dirInoId);
      if (!dirIno || !this.isDirectory(dirIno)) throw new Error('目标不是有效目录');
      if (dirIno.ptrs[0] !== 0xffff && dirIno.ptrs[0] < this.userStart) {
        throw new Error('系统目录（如 /sysdir）位于系统区，为避免破坏固件结构已禁止直接写入，请导入到用户目录');
      }

      // 验证文件名合法性
      WqxGbk.encodeName14(filename);

      // 若同名文件已存在，先删除旧文件
      const existing = this.listDirectory(dirInoId).find((e) => e.name.toLowerCase() === filename.toLowerCase());
      if (existing) {
        if (existing.isDir) throw new Error(`已存在同名文件夹：${filename}`);
        this.deleteEntry(dirInoId, existing.inodeId);
      }

      const data = fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes);
      const fullBlocks = Math.floor(data.length / WqxNand.DATA_BLOCK_SIZE);
      const tailBytes = data.length % WqxNand.DATA_BLOCK_SIZE;
      const dataBlockCount = Math.max(1, fullBlocks + (tailBytes > 0 ? 1 : 0));
      const needIndirect = dataBlockCount > 3;
      if (dataBlockCount > 3 + WqxNand.DATA_BLOCK_SIZE / 2) {
        throw new Error('文件过大，超出单级间接块寻址范围');
      }

      const totalAlloc = dataBlockCount + (needIndirect ? 1 : 0);
      const allocBlks = this._allocUserBlocks(totalAlloc);
      const dataBlks = allocBlks.slice(0, dataBlockCount);
      const indirectBlk = needIndirect ? allocBlks[dataBlockCount] : 0xffff;

      // 写入全部数据块
      for (let i = 0; i < dataBlockCount; i++) {
        const start = i * WqxNand.DATA_BLOCK_SIZE;
        const end = Math.min(data.length, start + WqxNand.DATA_BLOCK_SIZE);
        const chunk = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
        chunk.fill(0xff);
        if (start < end) chunk.set(data.subarray(start, end), 0);
        this.writeChipBlock(dataBlks[i], chunk);
      }

      // 若需要间接块，写入后续块号
      if (needIndirect) {
        const indData = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
        indData.fill(0xff);
        for (let i = 3; i < dataBlockCount; i++) {
          writeU16(indData, (i - 3) * 2, dataBlks[i]);
        }
        this.writeChipBlock(indirectBlk, indData);
      }

      // 写入新 Inode
      const newId = this._allocNewInodeId();
      const slotOff = this._findFreeInodeSlot();
      const ptrs = [
        dataBlks[0] ?? 0xffff,
        dataBlks[1] ?? 0xffff,
        dataBlks[2] ?? 0xffff,
        indirectBlk,
        0xffff,
        0xffff,
      ];
      const rec = {
        id: newId,
        mode: 0xefef,
        state: 0xc0,
        fullBlocks: data.length === 0 ? 0 : fullBlocks,
        tailBytes: data.length === 0 ? 0 : tailBytes,
        ptrs,
      };
      this._writeInodeRecord(slotOff, rec);
      this.inodes.set(newId, { ...rec, ctime: [], mtime: [], norOffset: slotOff });

      // 追加目录项
      this._appendDirEntry(dirInoId, newId, filename);
      return newId;
    }

    /**
     * 在指定目录下新建子文件夹
     */
    createDirectory(parentInoId, dirName) {
      const parentIno = this.inodes.get(parentInoId);
      if (!parentIno || !this.isDirectory(parentIno)) throw new Error('父目录无效');
      if (parentIno.ptrs[0] !== 0xffff && parentIno.ptrs[0] < this.userStart) {
        throw new Error('禁止在系统区目录下新建文件夹');
      }
      WqxGbk.encodeName14(dirName);
      const dup = this.listDirectory(parentInoId).find((e) => e.name.toLowerCase() === dirName.toLowerCase());
      if (dup) throw new Error(`已存在同名文件或目录：${dirName}`);

      const [dirBlk] = this._allocUserBlocks(1);
      const blkData = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
      blkData.fill(0xff);
      // 槽位 0 写入父目录 Inode 号与 ".."
      writeU16(blkData, 0, parentInoId);
      blkData.set(WqxGbk.encodeName14('..'), 2);
      this.writeChipBlock(dirBlk, blkData);

      const newId = this._allocNewInodeId();
      const slotOff = this._findFreeInodeSlot();
      const rec = {
        id: newId,
        mode: 0xffff,
        state: 0xc0,
        fullBlocks: 1,
        tailBytes: 0,
        ptrs: [dirBlk, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff],
      };
      this._writeInodeRecord(slotOff, rec);
      this.inodes.set(newId, { ...rec, ctime: [], mtime: [], norOffset: slotOff });

      this._appendDirEntry(parentInoId, newId, dirName);
      return newId;
    }

    /**
     * 原地更新已有用户文件内容（CoW 写回，保留原 Inode 号与目录项顺序）
     */
    updateFileContent(targetInoId, newBytes) {
      const targetIno = this.inodes.get(targetInoId);
      if (!targetIno) throw new Error(`目标 Inode ${targetInoId} 不存在`);
      if (this.isDirectory(targetIno)) throw new Error('不能对目录直接写入文件内容');
      if (targetIno.ptrs[0] !== 0xffff && targetIno.ptrs[0] < this.userStart) {
        throw new Error('系统区受保护文件禁止修改');
      }

      const data = newBytes instanceof Uint8Array ? newBytes : new Uint8Array(newBytes);
      const fullBlocks = Math.floor(data.length / WqxNand.DATA_BLOCK_SIZE);
      const tailBytes = data.length % WqxNand.DATA_BLOCK_SIZE;
      const dataBlockCount = Math.max(1, fullBlocks + (tailBytes > 0 ? 1 : 0));
      const needIndirect = dataBlockCount > 3;
      if (dataBlockCount > 3 + WqxNand.DATA_BLOCK_SIZE / 2) {
        throw new Error('文件过大，超出单级间接块寻址范围');
      }

      const oldDataBlks = this.getInodeDataBlocks(targetIno);
      const oldIndirectBlk = targetIno.ptrs[3] !== 0xffff ? targetIno.ptrs[3] : null;

      // 先分配新块并写入，确保 CoW 原子性
      const totalAlloc = dataBlockCount + (needIndirect ? 1 : 0);
      const allocBlks = this._allocUserBlocks(totalAlloc);
      const dataBlks = allocBlks.slice(0, dataBlockCount);
      const indirectBlk = needIndirect ? allocBlks[dataBlockCount] : 0xffff;

      for (let i = 0; i < dataBlockCount; i++) {
        const start = i * WqxNand.DATA_BLOCK_SIZE;
        const end = Math.min(data.length, start + WqxNand.DATA_BLOCK_SIZE);
        const chunk = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
        chunk.fill(0xff);
        if (start < end) chunk.set(data.subarray(start, end), 0);
        this.writeChipBlock(dataBlks[i], chunk);
      }

      if (needIndirect) {
        const indData = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
        indData.fill(0xff);
        for (let i = 3; i < dataBlockCount; i++) {
          writeU16(indData, (i - 3) * 2, dataBlks[i]);
        }
        this.writeChipBlock(indirectBlk, indData);
      }

      const newPtrs = [
        dataBlks[0] ?? 0xffff,
        dataBlks[1] ?? 0xffff,
        dataBlks[2] ?? 0xffff,
        indirectBlk,
        0xffff,
        0xffff,
      ];
      this._cowUpdateInode(targetIno, {
        fullBlocks: data.length === 0 ? 0 : fullBlocks,
        tailBytes: data.length === 0 ? 0 : tailBytes,
        ptrs: newPtrs,
      });

      // 释放旧块
      for (const cb of oldDataBlks) {
        if (cb >= this.userStart) {
          this.setBlockAllocated(cb, false);
          WqxNand.erasePhysicalBlock(this.nand, this.chipToPhysBlock(cb));
        }
      }
      if (oldIndirectBlk !== null && oldIndirectBlk >= this.userStart) {
        this.setBlockAllocated(oldIndirectBlk, false);
        WqxNand.erasePhysicalBlock(this.nand, this.chipToPhysBlock(oldIndirectBlk));
      }
    }

    /**
     * 重命名用户区文件或目录（原地更新 16 字节目录项）
     */
    renameEntry(parentInoId, targetInoId, newName) {
      const trimmed = (newName || '').trim();
      if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/')) {
        throw new Error('文件名无效（不能为空、"."、".." 或包含 "/"）');
      }
      const parentIno = this.inodes.get(parentInoId);
      const targetIno = this.inodes.get(targetInoId);
      if (!parentIno || !this.isDirectory(parentIno)) throw new Error('父目录无效');
      if (!targetIno) throw new Error(`目标 Inode ${targetInoId} 不存在`);
      if (targetIno.ptrs[0] !== 0xffff && targetIno.ptrs[0] < this.userStart) {
        throw new Error('禁止重命名系统区受保护文件或目录');
      }
      const nameBytes = WqxGbk.encodeName14(trimmed);

      const siblings = this.listDirectory(parentInoId, { sortBy: 'raw' });
      const dup = siblings.find((e) => e.inodeId !== targetInoId && e.name.toLowerCase() === trimmed.toLowerCase());
      if (dup) {
        throw new Error(`同目录下已存在同名项：${trimmed}`);
      }

      const dirBlks = this.getInodeDataBlocks(parentIno);
      for (let bIdx = 0; bIdx < dirBlks.length; bIdx++) {
        const cb = dirBlks[bIdx];
        if (cb < this.userStart) continue;
        const blkData = this.readChipBlock(cb);
        const startSlot = bIdx === 0 ? 1 : 0;
        for (let s = startSlot; s < WqxNand.DATA_BLOCK_SIZE / 16; s++) {
          const off = s * 16;
          if (readU16(blkData, off) === targetInoId) {
            blkData.set(nameBytes, off + 2);
            this.writeChipBlock(cb, blkData);
            return;
          }
        }
      }
      throw new Error('未在父目录中找到目标目录项（或父目录位于系统区）');
    }

    /**
     * 按指定顺序重写目录数据块（保留 Slot 0 父目录索引，紧缩已删除空洞并按新顺序写回 NAND）
     * @param {number} dirInoId
     * @param {{mode?: 'name-asc'|'name-desc'|'custom', dirsFirst?: boolean, orderedInodeIds?: number[]}} options
     */
    sortAndWriteDirectory(dirInoId, options = {}) {
      const dirIno = this.inodes.get(dirInoId);
      if (!dirIno || !this.isDirectory(dirIno)) throw new Error('目标不是有效目录');
      const dirBlks = this.getInodeDataBlocks(dirIno);
      if (dirBlks.length === 0) throw new Error('目录无数据块');
      if (dirBlks.some((cb) => cb < this.userStart)) {
        throw new Error('系统区目录（如 /sysdir）禁止重写排序');
      }

      const mode = options.mode || 'name-asc';
      const dirsFirst = options.dirsFirst !== false;
      const orderedIds = Array.isArray(options.orderedInodeIds) ? options.orderedInodeIds : null;

      // 读取全部块，保留 Block 0 Slot 0（..）以及特殊项
      const rawBlocks = dirBlks.map((cb) => this.readChipBlock(cb));
      const slot0 = rawBlocks[0].slice(0, 16);
      const collected = [];

      for (let bIdx = 0; bIdx < rawBlocks.length; bIdx++) {
        const blk = rawBlocks[bIdx];
        const startSlot = bIdx === 0 ? 1 : 0;
        for (let s = startSlot; s < WqxNand.DATA_BLOCK_SIZE / 16; s++) {
          const off = s * 16;
          const eid = readU16(blk, off);
          if (eid === 0x0000 || eid === 0xffff) continue;
          const name = WqxGbk.decodeName14(blk, off + 2);
          if (!name || name === '..') continue;
          const target = this.inodes.get(eid);
          collected.push({
            inodeId: eid,
            name,
            isDot: name === '.',
            isDir: target ? this.isDirectory(target) : false,
            raw16: blk.slice(off, off + 16),
          });
        }
      }

      const dotEntries = collected.filter((e) => e.isDot);
      const normalEntries = collected.filter((e) => !e.isDot);

      if (mode === 'custom' && orderedIds) {
        const rank = new Map();
        orderedIds.forEach((id, idx) => rank.set(id, idx));
        normalEntries.sort((a, b) => {
          const ra = rank.has(a.inodeId) ? rank.get(a.inodeId) : 0x7fffffff;
          const rb = rank.has(b.inodeId) ? rank.get(b.inodeId) : 0x7fffffff;
          return ra - rb;
        });
      } else if (mode === 'name-desc') {
        normalEntries.sort((a, b) => {
          if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return b.name.localeCompare(a.name, 'zh-CN');
        });
      } else {
        normalEntries.sort((a, b) => {
          if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name, 'zh-CN');
        });
      }

      const finalEntries = [...dotEntries, ...normalEntries];
      const slotsPerBlock = WqxNand.DATA_BLOCK_SIZE / 16;

      let cursor = 0;
      for (let bIdx = 0; bIdx < dirBlks.length; bIdx++) {
        const outBlk = new Uint8Array(WqxNand.DATA_BLOCK_SIZE);
        outBlk.fill(0xff);
        let slot = 0;
        if (bIdx === 0) {
          outBlk.set(slot0, 0);
          slot = 1;
        }
        while (slot < slotsPerBlock && cursor < finalEntries.length) {
          outBlk.set(finalEntries[cursor].raw16, slot * 16);
          slot++;
          cursor++;
        }
        this.writeChipBlock(dirBlks[bIdx], outBlk);
      }
      return finalEntries.length;
    }

    /**
     * 整体排序并写回全部用户区目录（从根目录递归遍历）
     */
    sortAllUserDirectories(options = {}) {
      const visited = new Set();
      let sortedDirs = 0;
      let totalEntries = 0;

      const walk = (dirId) => {
        if (visited.has(dirId)) return;
        visited.add(dirId);
        const dirIno = this.inodes.get(dirId);
        if (!dirIno || !this.isDirectory(dirIno)) return;
        const dirBlks = this.getInodeDataBlocks(dirIno);
        const isSys = dirBlks.length === 0 || dirBlks.some((cb) => cb < this.userStart);
        if (!isSys) {
          totalEntries += this.sortAndWriteDirectory(dirId, options);
          sortedDirs++;
        }
        const children = this.listDirectory(dirId, { sortBy: 'raw' });
        for (const child of children) {
          if (child.isDir) walk(child.inodeId);
        }
      };

      walk(0);
      return { sortedDirs, totalEntries };
    }

    /**
     * 移动用户区文件或文件夹到另一个用户区目录（支持拖拽移动）
     */
    moveEntry(srcDirId, targetInoId, dstDirId) {
      if (srcDirId === dstDirId) return;
      const srcDir = this.inodes.get(srcDirId);
      const dstDir = this.inodes.get(dstDirId);
      const targetIno = this.inodes.get(targetInoId);
      if (!srcDir || !this.isDirectory(srcDir)) throw new Error('源目录无效');
      if (!dstDir || !this.isDirectory(dstDir)) throw new Error('目标目录无效');
      if (!targetIno) throw new Error(`目标 Inode ${targetInoId} 不存在`);
      if (targetInoId === dstDirId) throw new Error('不能将目录移动到自身');

      const srcBlks = this.getInodeDataBlocks(srcDir);
      const dstBlks = this.getInodeDataBlocks(dstDir);
      if (srcBlks.some((cb) => cb < this.userStart) || dstBlks.some((cb) => cb < this.userStart)) {
        throw new Error('系统区目录禁止移入或移出文件');
      }
      if (targetIno.ptrs[0] !== 0xffff && targetIno.ptrs[0] < this.userStart) {
        throw new Error('系统区受保护文件或目录禁止移动');
      }

      // 若移动的是目录，防止移入自己的子目录造成环路
      if (this.isDirectory(targetIno)) {
        const isDescendant = (parentId, needleId, seen = new Set()) => {
          if (seen.has(parentId)) return false;
          seen.add(parentId);
          for (const child of this.listDirectory(parentId, { sortBy: 'raw' })) {
            if (child.inodeId === needleId) return true;
            if (child.isDir && isDescendant(child.inodeId, needleId, seen)) return true;
          }
          return false;
        };
        if (isDescendant(targetInoId, dstDirId)) {
          throw new Error('不能将目录移动到其子目录中');
        }
      }

      const srcList = this.listDirectory(srcDirId, { sortBy: 'raw' });
      const hit = srcList.find((e) => e.inodeId === targetInoId);
      if (!hit) throw new Error('源目录中未找到要移动的项目');

      const dstDup = this.listDirectory(dstDirId, { sortBy: 'raw' }).find(
        (e) => e.name.toLowerCase() === hit.name.toLowerCase()
      );
      if (dstDup) throw new Error(`目标目录已存在同名项：${hit.name}`);

      // 1. 先在目标目录写入目录项
      this._appendDirEntry(dstDirId, targetInoId, hit.name);

      // 2. 从源目录清除旧目录项
      let removed = false;
      for (let bIdx = 0; bIdx < srcBlks.length; bIdx++) {
        const cb = srcBlks[bIdx];
        const blkData = this.readChipBlock(cb);
        const startSlot = bIdx === 0 ? 1 : 0;
        for (let s = startSlot; s < WqxNand.DATA_BLOCK_SIZE / 16; s++) {
          const off = s * 16;
          if (readU16(blkData, off) === targetInoId) {
            writeU16(blkData, off, 0x0000);
            this.writeChipBlock(cb, blkData);
            removed = true;
            break;
          }
        }
        if (removed) break;
      }

      // 3. 若移动的是目录，更新其 Slot 0 的父目录 Inode 号
      if (this.isDirectory(targetIno)) {
        const tBlks = this.getInodeDataBlocks(targetIno);
        if (tBlks.length > 0 && tBlks[0] >= this.userStart) {
          const tBlkData = this.readChipBlock(tBlks[0]);
          writeU16(tBlkData, 0, dstDirId);
          this.writeChipBlock(tBlks[0], tBlkData);
        }
      }
      this.dirty = true;
    }

    /**
     * 生成 NAND 容量可视化报告（物理块状态位图 + 顶层目录占用 + 最大文件排行）
     */
    getStorageReport() {
      const blkSize = WqxNand.DATA_BLOCK_SIZE;
      const totalBlocks = this.totalNandBlocks;
      const usedSet = this.getUsedBlocksSet();
      const blockStates = new Uint8Array(totalBlocks); // 0=system, 1=user_used, 2=user_free

      let systemBlocks = 0;
      let userUsedBlocks = 0;
      let userFreeBlocks = 0;

      for (let pb = 0; pb < totalBlocks; pb++) {
        const cb = pb + 2;
        if (cb < this.userStart) {
          blockStates[pb] = 0;
          systemBlocks++;
        } else {
          const alloc = this.bitmapOff >= 0 ? this.isBlockAllocated(cb) : usedSet.has(cb);
          if (alloc) {
            blockStates[pb] = 1;
            userUsedBlocks++;
          } else {
            blockStates[pb] = 2;
            userFreeBlocks++;
          }
        }
      }

      const allFiles = [];
      const visitedDirs = new Set();

      const measureTree = (dirId, prefixPath) => {
        if (visitedDirs.has(dirId)) return { bytes: 0, blocks: 0, fileCount: 0 };
        visitedDirs.add(dirId);
        let bytes = 0;
        let blocks = 0;
        let fileCount = 0;
        const entries = this.listDirectory(dirId, { sortBy: 'raw' });
        for (const e of entries) {
          const fullPath = prefixPath === '/' ? `/${e.name}` : `${prefixPath}/${e.name}`;
          if (e.isDir) {
            const sub = measureTree(e.inodeId, fullPath);
            bytes += sub.bytes;
            blocks += sub.blocks + e.blocks;
            fileCount += sub.fileCount;
          } else {
            bytes += e.size;
            blocks += e.blocks;
            fileCount += 1;
            allFiles.push({
              inodeId: e.inodeId,
              parentId: dirId,
              name: e.name,
              path: fullPath,
              size: e.size,
              blocks: e.blocks,
              isSystem: e.isSystem,
            });
          }
        }
        return { bytes, blocks, fileCount };
      };

      const rootEntries = this.listDirectory(0, { sortBy: 'raw' });
      const rootBreakdown = [];
      for (const e of rootEntries) {
        if (e.isDir) {
          const sub = measureTree(e.inodeId, `/${e.name}`);
          rootBreakdown.push({
            inodeId: e.inodeId,
            name: e.name,
            isDir: true,
            isSystem: e.isSystem,
            bytes: sub.bytes,
            blocks: sub.blocks + e.blocks,
            fileCount: sub.fileCount,
          });
        } else {
          allFiles.push({
            inodeId: e.inodeId,
            parentId: 0,
            name: e.name,
            path: `/${e.name}`,
            size: e.size,
            blocks: e.blocks,
            isSystem: e.isSystem,
          });
          rootBreakdown.push({
            inodeId: e.inodeId,
            name: e.name,
            isDir: false,
            isSystem: e.isSystem,
            bytes: e.size,
            blocks: e.blocks,
            fileCount: 1,
          });
        }
      }

      allFiles.sort((a, b) => b.size - a.size);
      rootBreakdown.sort((a, b) => b.bytes - a.bytes);

      return {
        blockSize: blkSize,
        totalBlocks,
        totalBytes: totalBlocks * blkSize,
        systemBlocks,
        systemBytes: systemBlocks * blkSize,
        userTotalBlocks: userUsedBlocks + userFreeBlocks,
        userTotalBytes: (userUsedBlocks + userFreeBlocks) * blkSize,
        userUsedBlocks,
        userUsedBytes: userUsedBlocks * blkSize,
        userFreeBlocks,
        userFreeBytes: userFreeBlocks * blkSize,
        blockStates,
        topFiles: allFiles.slice(0, 10),
        rootBreakdown: rootBreakdown.slice(0, 8),
      };
    }

    /**
     * 删除指定目录下的文件或目录（支持 recursive 递归删除非空用户目录）
     */
    deleteEntry(parentInoId, targetInoId, options = {}) {
      const parentIno = this.inodes.get(parentInoId);
      const targetIno = this.inodes.get(targetInoId);
      if (!parentIno || !this.isDirectory(parentIno)) throw new Error('父目录无效');
      if (!targetIno) throw new Error(`目标 Inode ${targetInoId} 不存在`);
      if (targetIno.ptrs[0] !== 0xffff && targetIno.ptrs[0] < this.userStart) {
        throw new Error('禁止删除系统区受保护文件或目录');
      }
      if (this.isDirectory(targetIno)) {
        const children = this.listDirectory(targetInoId, { sortBy: 'raw' });
        if (children.length > 0) {
          if (!options.recursive) {
            throw new Error(`目录非空（包含 ${children.length} 项），请先清空或启用递归删除`);
          }
          for (const child of children) {
            this.deleteEntry(targetInoId, child.inodeId, { recursive: true });
          }
        }
      }

      // 1. 从父目录块中清除该目录项（inode_id 置为 0x0000）
      const dirBlks = this.getInodeDataBlocks(parentIno);
      let removed = false;
      for (const cb of dirBlks) {
        if (cb < this.userStart) continue;
        const blkData = this.readChipBlock(cb);
        for (let off = 0; off + 16 <= blkData.length; off += 16) {
          if (readU16(blkData, off) === targetInoId) {
            writeU16(blkData, off, 0x0000);
            this.writeChipBlock(cb, blkData);
            removed = true;
            break;
          }
        }
        if (removed) break;
      }
      if (!removed) throw new Error('未在父目录中找到对应的目录项');

      // 2. 回收用户区数据块与间接块
      const dataBlks = this.getInodeDataBlocks(targetIno);
      for (const cb of dataBlks) {
        if (cb >= this.userStart) {
          this.setBlockAllocated(cb, false);
          WqxNand.erasePhysicalBlock(this.nand, this.chipToPhysBlock(cb));
        }
      }
      if (targetIno.ptrs[3] !== 0xffff && targetIno.ptrs[3] >= this.userStart) {
        this.setBlockAllocated(targetIno.ptrs[3], false);
        WqxNand.erasePhysicalBlock(this.nand, this.chipToPhysBlock(targetIno.ptrs[3]));
      }

      // 3. 将 NOR 中该 Inode 的状态字节从 0xC0 置为 0x00 (已删除)
      this.nor[targetIno.norOffset + 4] = 0x00;
      this.inodes.delete(targetInoId);
      this.dirty = true;
    }
  }

  return { WqxFileSystem };
});
