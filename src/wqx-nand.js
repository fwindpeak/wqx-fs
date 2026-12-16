/**
 * 文曲星 NAND 物理块读写与校验算法模块
 * 1:1 对齐 wqx-nand-converter/src/core/wqxNand.ts 与 NC2000-wasm/nand.cpp
 */
const PAGE_DATA_SIZE = 512;
  const PAGE_OOB_SIZE = 16;
  const PAGE_TOTAL_SIZE = 528;
  const PAGES_PER_BLOCK = 32;
  const DATA_BLOCK_SIZE = 16384; // 32 * 512
  const NAND_BLOCK_SIZE = 16896; // 32 * 528
  const NAND_TRAILER_SIZE = 2;

  const PARITY_TABLE = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    v ^= v >> 4;
    v ^= v >> 2;
    v ^= v >> 1;
    PARITY_TABLE[i] = v & 1;
  }

  function detectNandFormat(fileSize) {
    if (fileSize > 0 && fileSize % NAND_BLOCK_SIZE === 0) return 'raw';
    if (fileSize > NAND_TRAILER_SIZE && fileSize % NAND_BLOCK_SIZE === NAND_TRAILER_SIZE) return 'wqxfixer';
    return null;
  }

  function calXorSum(pageData, offset = 0) {
    let acc = 0;
    for (let i = 0; i < PAGE_DATA_SIZE; i++) {
      acc ^= pageData[offset + i];
    }
    return acc & 0xff;
  }

  function calEccCheck(pageData, offset = 0) {
    const oddXor = new Uint8Array(9);
    const evenXor = new Uint8Array(9);
    let totalXor = 0;

    for (let i = 0; i < PAGE_DATA_SIZE; i++) {
      const b = pageData[offset + i];
      totalXor ^= b;
      for (let k = 0; k < 9; k++) {
        if ((i & (1 << k)) !== 0) {
          oddXor[k] ^= b;
        } else {
          evenXor[k] ^= b;
        }
      }
    }

    let ecc0 = 0;
    let ecc1 = 0;
    for (let k = 0; k < 8; k++) {
      if (PARITY_TABLE[oddXor[k]]) ecc0 |= 1 << k;
      if (PARITY_TABLE[evenXor[k]]) ecc1 |= 1 << k;
    }

    let ecc2 = 0;
    if (PARITY_TABLE[oddXor[8]]) ecc2 |= 0x10;
    if (PARITY_TABLE[evenXor[8]]) ecc2 |= 0x01;
    if (PARITY_TABLE[totalXor & 0xaa]) ecc2 |= 0x20;
    if (PARITY_TABLE[totalXor & 0x55]) ecc2 |= 0x02;
    if (PARITY_TABLE[totalXor & 0xcc]) ecc2 |= 0x40;
    if (PARITY_TABLE[totalXor & 0x33]) ecc2 |= 0x04;
    if (PARITY_TABLE[totalXor & 0xf0]) ecc2 |= 0x80;
    if (PARITY_TABLE[totalXor & 0x0f]) ecc2 |= 0x08;

    return [ecc0, ecc1, ecc2];
  }

  function calBlockChecksum(nandBytes, blockOffset) {
    let sum = 0;
    const limit = NAND_BLOCK_SIZE - 2; // 16894
    for (let i = 0; i < limit; i++) {
      sum = (sum + nandBytes[blockOffset + i]) & 0xffff;
    }
    return sum;
  }

  /**
   * 将 16384 字节数据写入 NAND 指定的物理块，自动计算全部 32 页 ECC/XOR 及 Page 31 16-bit 块校验和
   * @param {Uint8Array} nandBytes
   * @param {number} physBlk
   * @param {Uint8Array} blockData16k - 长度 <= 16384，不足部分以 0xFF 填充
   * @param {number|null} lbn - 系统区块写入 LBN，用户区块传 null (写 0xFFFF)
   * @param {number} versionByte - Page 31 OOB[13]，默认 0xFF（或 WqxFixer 格式传入 0x31 等）
   */
  function writePhysicalBlock(nandBytes, physBlk, blockData16k, lbn = null, versionByte = 0xff) {
    const base = physBlk * NAND_BLOCK_SIZE;
    if (base < 0 || base + NAND_BLOCK_SIZE > nandBytes.length) {
      throw new Error(`物理块号越界：physBlk=${physBlk}`);
    }

    const padded = new Uint8Array(DATA_BLOCK_SIZE);
    padded.fill(0xff);
    padded.set(blockData16k.subarray(0, Math.min(DATA_BLOCK_SIZE, blockData16k.length)), 0);

    for (let p = 0; p < PAGES_PER_BLOCK; p++) {
      const pageOff = base + p * PAGE_TOTAL_SIZE;
      const dataOff = p * PAGE_DATA_SIZE;
      nandBytes.set(padded.subarray(dataOff, dataOff + PAGE_DATA_SIZE), pageOff);

      const oobOff = pageOff + PAGE_DATA_SIZE;
      nandBytes.fill(0xff, oobOff, oobOff + PAGE_OOB_SIZE);

      if (p === 0 && lbn !== null && lbn !== undefined) {
        nandBytes[oobOff + 0] = lbn & 0xff;
        nandBytes[oobOff + 1] = (lbn >> 8) & 0xff;
      }

      const [ecc0, ecc1, ecc2] = calEccCheck(padded, dataOff);
      nandBytes[oobOff + 6] = ecc0;
      nandBytes[oobOff + 7] = ecc1;
      nandBytes[oobOff + 8] = ecc2;
      nandBytes[oobOff + 9] = 0xaa;
      nandBytes[oobOff + 10] = calXorSum(padded, dataOff);

      if (p === PAGES_PER_BLOCK - 1) {
        nandBytes[oobOff + 13] = versionByte & 0xff;
      }
    }

    const checksum = calBlockChecksum(nandBytes, base);
    const lastOob = base + (PAGES_PER_BLOCK - 1) * PAGE_TOTAL_SIZE + PAGE_DATA_SIZE;
    nandBytes[lastOob + 14] = checksum & 0xff;
    nandBytes[lastOob + 15] = (checksum >> 8) & 0xff;
  }

  function erasePhysicalBlock(nandBytes, physBlk) {
    const base = physBlk * NAND_BLOCK_SIZE;
    if (base < 0 || base + NAND_BLOCK_SIZE > nandBytes.length) return;
    nandBytes.fill(0xff, base, base + NAND_BLOCK_SIZE);
  }

  function readPhysicalBlock(nandBytes, physBlk) {
    const base = physBlk * NAND_BLOCK_SIZE;
    if (base < 0 || base + NAND_BLOCK_SIZE > nandBytes.length) {
      return null;
    }
    const out = new Uint8Array(DATA_BLOCK_SIZE);
    for (let p = 0; p < PAGES_PER_BLOCK; p++) {
      const src = base + p * PAGE_TOTAL_SIZE;
      out.set(nandBytes.subarray(src, src + PAGE_DATA_SIZE), p * PAGE_DATA_SIZE);
    }
    return out;
  }

  function verifyPhysicalBlock(nandBytes, physBlk) {
    const base = physBlk * NAND_BLOCK_SIZE;
    if (base < 0 || base + NAND_BLOCK_SIZE > nandBytes.length) {
      return { valid: false, reason: 'out_of_range' };
    }
    const lastOob = base + (PAGES_PER_BLOCK - 1) * PAGE_TOTAL_SIZE + PAGE_DATA_SIZE;
    if (nandBytes[lastOob + 9] === 0xff && nandBytes[base + PAGE_DATA_SIZE + 9] === 0xff) {
      return { valid: true, blank: true };
    }
    for (let p = 0; p < PAGES_PER_BLOCK; p++) {
      const pageOff = base + p * PAGE_TOTAL_SIZE;
      const oobOff = pageOff + PAGE_DATA_SIZE;
      if (nandBytes[oobOff + 9] !== 0xaa) continue;
      const [e0, e1, e2] = calEccCheck(nandBytes, pageOff);
      if (nandBytes[oobOff + 6] !== e0 || nandBytes[oobOff + 7] !== e1 || nandBytes[oobOff + 8] !== e2) {
        return { valid: false, reason: `ecc_mismatch_page_${p}` };
      }
      const xor = calXorSum(nandBytes, pageOff);
      if (nandBytes[oobOff + 10] !== xor) {
        return { valid: false, reason: `xor_mismatch_page_${p}` };
      }
    }
    const expected = calBlockChecksum(nandBytes, base);
    const actual = nandBytes[lastOob + 14] | (nandBytes[lastOob + 15] << 8);
    if (expected !== actual) {
      return { valid: false, reason: `checksum_mismatch_${actual.toString(16)}_vs_${expected.toString(16)}` };
    }
    return { valid: true, blank: false };
  }

  function inspectNand(nandBytes) {
    const fileSize = nandBytes.length;
    const format = detectNandFormat(fileSize);
    if (!format) {
      return {
        valid: false,
        error: `文件大小不合法（${fileSize.toLocaleString()} B），需为 16896 × N（raw）或 16896 × N + 2（wqxfixer）`,
      };
    }
    const blockCount = Math.floor(fileSize / NAND_BLOCK_SIZE);
    let startBlock = null;
    if (format === 'wqxfixer') {
      startBlock = nandBytes[fileSize - 2] | (nandBytes[fileSize - 1] << 8);
    } else if (nandBytes[PAGE_DATA_SIZE + 9] === 0xaa) {
      startBlock = nandBytes[PAGE_DATA_SIZE + 0] | (nandBytes[PAGE_DATA_SIZE + 1] << 8);
    }

    let validChecksumBlocks = 0;
    let checkedBlocks = 0;
    let blankBlocks = 0;
    for (let b = 0; b < blockCount; b++) {
      const base = b * NAND_BLOCK_SIZE;
      const lastOob = base + (PAGES_PER_BLOCK - 1) * PAGE_TOTAL_SIZE + PAGE_DATA_SIZE;
      if (nandBytes[lastOob + 9] === 0xff) {
        blankBlocks++;
      } else {
        checkedBlocks++;
        const expected = calBlockChecksum(nandBytes, base);
        const actual = nandBytes[lastOob + 14] | (nandBytes[lastOob + 15] << 8);
        if (expected === actual) validChecksumBlocks++;
      }
    }

    return {
      valid: true,
      format,
      fileSize,
      blockCount,
      outputSize: blockCount * DATA_BLOCK_SIZE,
      startBlock,
      endBlock: startBlock !== null ? startBlock + blockCount - 1 : null,
      checkedBlocks,
      validChecksumBlocks,
      blankBlocks,
    };
  }

  function nandToData(nandBytes) {
    const info = inspectNand(nandBytes);
    if (!info.valid) throw new Error(info.error);
    const out = new Uint8Array(info.blockCount * DATA_BLOCK_SIZE);
    for (let b = 0; b < info.blockCount; b++) {
      const blk = readPhysicalBlock(nandBytes, b);
      out.set(blk, b * DATA_BLOCK_SIZE);
    }
    return { data: out, info };
  }

  function dataToNand(datBytes, options = {}) {
    const format = options.format === 'wqxfixer' ? 'wqxfixer' : 'raw';
    const startBlock = options.startBlock ?? 0x0002;
    const versionByte = options.versionByte ?? 0x31;
    if (datBytes.length === 0 || datBytes.length % DATA_BLOCK_SIZE !== 0) {
      throw new Error(`DAT 文件大小必须为 16384 字节的整数倍，当前为 ${datBytes.length} 字节`);
    }
    const blockCount = datBytes.length / DATA_BLOCK_SIZE;
    const totalSize = blockCount * NAND_BLOCK_SIZE + (format === 'wqxfixer' ? NAND_TRAILER_SIZE : 0);
    const out = new Uint8Array(totalSize);
    for (let b = 0; b < blockCount; b++) {
      const slice = datBytes.subarray(b * DATA_BLOCK_SIZE, (b + 1) * DATA_BLOCK_SIZE);
      writePhysicalBlock(out, b, slice, startBlock + b, versionByte);
    }
    if (format === 'wqxfixer') {
      out[totalSize - 2] = startBlock & 0xff;
      out[totalSize - 1] = (startBlock >> 8) & 0xff;
    }
    return { nand: out, blockCount, format, startBlock };
  }

export {
  PAGE_DATA_SIZE,
  PAGE_OOB_SIZE,
  PAGE_TOTAL_SIZE,
  PAGES_PER_BLOCK,
  DATA_BLOCK_SIZE,
  NAND_BLOCK_SIZE,
  NAND_TRAILER_SIZE,
  detectNandFormat,
  calXorSum,
  calEccCheck,
  calBlockChecksum,
  readPhysicalBlock,
  writePhysicalBlock,
  erasePhysicalBlock,
  verifyPhysicalBlock,
  inspectNand,
  nandToData,
  dataToNand,
};

export default {
  PAGE_DATA_SIZE,
  PAGE_OOB_SIZE,
  PAGE_TOTAL_SIZE,
  PAGES_PER_BLOCK,
  DATA_BLOCK_SIZE,
  NAND_BLOCK_SIZE,
  NAND_TRAILER_SIZE,
  detectNandFormat,
  calXorSum,
  calEccCheck,
  calBlockChecksum,
  readPhysicalBlock,
  writePhysicalBlock,
  erasePhysicalBlock,
  verifyPhysicalBlock,
  inspectNand,
  nandToData,
  dataToNand,
};
