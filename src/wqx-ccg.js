/**
 * 文曲星 CCG.BIN 字库与 570 图标解析、渲染与导出模块
 * 经过 nc2000 真实 /sysdir/CCG.BIN (1,212,416 B) 逐像素验证
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./gbk-codec'));
  } else {
    root.WqxCcg = factory(root.WqxGbk);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WqxGbk) {
  const SECTIONS = {
    ASCII_8X16: { off: 0x000000, count: 160, w: 8, h: 16, bpg: 16 },
    ASCII_8X8:  { off: 0x001000, count: 256, w: 8, h: 8,  bpg: 8 },
    ASCII_8X10: { off: 0x001800, count: 256, w: 8, h: 10, bpg: 10 },
    ASCII_6X12: { off: 0x002200, count: 256, w: 6, h: 12, bpg: 12 },
    CJK_16X16:  { off: 0x014000, count: 20902, w: 16, h: 16, bpg: 32, cpStart: 0x4e00, cpEnd: 0x9fa5 },
    CJK_12X12:  { off: 0x0b8000, count: 20902, w: 12, h: 12, bpg: 18, cpStart: 0x4e00, cpEnd: 0x9fa5, perBlock: 910, blockSize: 16384 },
    SYM_16X16:  { off: 0x114000, count: 846, w: 16, h: 16, bpg: 32 },
    ICON_16X16: { off: 0x114000 + 846 * 32, count: 570, w: 16, h: 16, bpg: 32 },
    SYM_12X12:  { off: 0x120000, count: 848, w: 12, h: 12, bpg: 18 },
    EXT_12X12:  { off: 0x124000, count: 101, w: 12, h: 12, bpg: 18 },
  };

  class WqxCcgFont {
    constructor(bytes) {
      if (!bytes || bytes.length < 0x124000) {
        throw new Error(`CCG.BIN 文件大小异常（${bytes ? bytes.length : 0} 字节），标准大小为 1,212,416 字节`);
      }
      this.data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    }

    getAscii8x16(code) {
      if (code < 0 || code >= SECTIONS.ASCII_8X16.count) return null;
      const off = SECTIONS.ASCII_8X16.off + code * 16;
      return { w: 8, h: 16, bytes: this.data.subarray(off, off + 16), packed: false };
    }

    getAscii6x12(code) {
      if (code < 0 || code >= SECTIONS.ASCII_6X12.count) return null;
      const off = SECTIONS.ASCII_6X12.off + code * 12;
      return { w: 6, h: 12, bytes: this.data.subarray(off, off + 12), packed: false };
    }

    getCjk16x16(cp) {
      if (cp < 0x4e00 || cp > 0x9fa5) return null;
      const off = SECTIONS.CJK_16X16.off + (cp - 0x4e00) * 32;
      return { w: 16, h: 16, bytes: this.data.subarray(off, off + 32), packed: false };
    }

    getCjk12x12(cp) {
      if (cp < 0x4e00 || cp > 0x9fa5) return null;
      const idx = cp - 0x4e00;
      const blk = Math.floor(idx / 910);
      const rem = idx % 910;
      const off = SECTIONS.CJK_12X12.off + blk * 16384 + rem * 18;
      return { w: 12, h: 12, bytes: this.data.subarray(off, off + 18), packed: true };
    }

    getSymbol16x16(index) {
      if (index < 0 || index >= SECTIONS.SYM_16X16.count) return null;
      const off = SECTIONS.SYM_16X16.off + index * 32;
      return { w: 16, h: 16, bytes: this.data.subarray(off, off + 32), packed: false };
    }

    getSymbol12x12(index) {
      if (index < 0 || index >= SECTIONS.SYM_12X12.count) return null;
      const off = SECTIONS.SYM_12X12.off + index * 18;
      return { w: 12, h: 12, bytes: this.data.subarray(off, off + 18), packed: true };
    }

    getIcon16x16(iconIdx) {
      if (iconIdx < 0 || iconIdx >= SECTIONS.ICON_16X16.count) return null;
      const off = SECTIONS.ICON_16X16.off + iconIdx * 32;
      return { w: 16, h: 16, bytes: this.data.subarray(off, off + 32), packed: false };
    }

    /**
     * 将图标索引 (0..569) 映射到 GBK 用户区码位 (0xAAA1..0xAFFE, 剩余 6 个映射到 0xF8A1..0xF8A6)
     */
    static iconIndexToGbkCode(iconIdx) {
      if (iconIdx < 564) {
        const hi = 0xaa + Math.floor(iconIdx / 94);
        const lo = 0xa1 + (iconIdx % 94);
        return (hi << 8) | lo;
      }
      return (0xf8 << 8) | (0xa1 + (iconIdx - 564));
    }

    static getPixel(glyph, x, y) {
      if (!glyph) return 0;
      if (glyph.packed) {
        const bitIdx = y * glyph.w + x;
        return (glyph.bytes[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
      }
      const rowBytes = Math.ceil(glyph.w / 8);
      const b = glyph.bytes[y * rowBytes + (x >> 3)];
      return (b >> (7 - (x & 7))) & 1;
    }

    /**
     * 根据字符与字号 (16 或 12) 查找点阵
     */
    getGlyphForChar(ch, size = 16) {
      const cp = ch.charCodeAt(0);
      if (cp < 0x80) {
        return size === 16 ? this.getAscii8x16(cp) : this.getAscii6x12(cp);
      }
      if (cp >= 0x4e00 && cp <= 0x9fa5) {
        return size === 16 ? this.getCjk16x16(cp) : this.getCjk12x12(cp);
      }
      // 尝试按 GB2312 区位查找符号 (0xA1A1..0xA9FE)
      const gbk = WqxGbk.encodeGbk(ch);
      if (gbk.length === 2 && gbk[0] >= 0xa1 && gbk[0] <= 0xa9 && gbk[1] >= 0xa1 && gbk[1] <= 0xfe) {
        const symIdx = (gbk[0] - 0xa1) * 94 + (gbk[1] - 0xa1);
        return size === 16 ? this.getSymbol16x16(symIdx) : this.getSymbol12x12(symIdx);
      }
      // 尝试按 GBK 图标区查找 (0xAAA1..0xAFFE)
      if (size === 16 && gbk.length === 2 && gbk[0] >= 0xaa && gbk[0] <= 0xaf && gbk[1] >= 0xa1 && gbk[1] <= 0xfe) {
        const iconIdx = (gbk[0] - 0xaa) * 94 + (gbk[1] - 0xa1);
        return this.getIcon16x16(iconIdx);
      }
      return null;
    }

    /**
     * 导出标准 GBK 线性字库（按 GBK 双字节 0x8140..0xFEFE 顺序，每区 190 码位跳过 0x7F）
     * size=16: 每字 32 字节（含汉字、GB2312 符号与 570 个 16×16 图标）
     * size=12: 每字 18 字节（紧凑打包，含汉字与 GB2312 符号）
     */
    exportLinearGbkFont(size = 16) {
      const bpg = size === 16 ? 32 : 18;
      const totalSlots = 126 * 190; // (0xFE - 0x81 + 1) * 190 = 23,940
      const out = new Uint8Array(totalSlots * bpg);
      const pair = new Uint8Array(2);
      let populated = 0;

      for (let hi = 0x81; hi <= 0xfe; hi++) {
        for (let lo = 0x40; lo <= 0xfe; lo++) {
          if (lo === 0x7f) continue;
          const slot = (hi - 0x81) * 190 + (lo < 0x7f ? lo - 0x40 : lo - 0x41);
          let glyph = null;

          if (hi >= 0xa1 && hi <= 0xa9 && lo >= 0xa1 && lo <= 0xfe) {
            const symIdx = (hi - 0xa1) * 94 + (lo - 0xa1);
            glyph = size === 16 ? this.getSymbol16x16(symIdx) : this.getSymbol12x12(symIdx);
          } else if (size === 16 && hi >= 0xaa && hi <= 0xaf && lo >= 0xa1 && lo <= 0xfe) {
            const iconIdx = (hi - 0xaa) * 94 + (lo - 0xa1);
            glyph = this.getIcon16x16(iconIdx);
          } else if (size === 16 && hi === 0xf8 && lo >= 0xa1 && lo <= 0xa6) {
            glyph = this.getIcon16x16(564 + (lo - 0xa1));
          } else {
            pair[0] = hi;
            pair[1] = lo;
            const ch = WqxGbk.decodeGbk(pair);
            if (ch.length === 1) {
              const cp = ch.charCodeAt(0);
              if (cp >= 0x4e00 && cp <= 0x9fa5) {
                glyph = size === 16 ? this.getCjk16x16(cp) : this.getCjk12x12(cp);
              }
            }
          }

          if (glyph) {
            out.set(glyph.bytes, slot * bpg);
            populated++;
          }
        }
      }
      return { bytes: out, populated, totalSlots, bytesPerGlyph: bpg };
    }

    exportAsciiFont(size = 16) {
      if (size === 16) {
        return this.data.slice(SECTIONS.ASCII_8X16.off, SECTIONS.ASCII_8X16.off + 160 * 16);
      }
      return this.data.slice(SECTIONS.ASCII_6X12.off, SECTIONS.ASCII_6X12.off + 256 * 12);
    }

    exportIconsCHeader() {
      const lines = [
        '/* Wenquxing CCG.BIN 570 x 16x16 Icons (32 bytes each, MSB-left row-major) */',
        '#pragma once',
        '#include <stdint.h>',
        '',
        '#define WQX_ICON_COUNT 570',
        '#define WQX_ICON_BYTES 32',
        '',
        'static const uint8_t WQX_ICONS_16X16[WQX_ICON_COUNT][WQX_ICON_BYTES] = {',
      ];
      for (let i = 0; i < 570; i++) {
        const g = this.getIcon16x16(i);
        const gbk = WqxCcgFont.iconIndexToGbkCode(i).toString(16).toUpperCase();
        const hex = Array.from(g.bytes).map((b) => '0x' + b.toString(16).padStart(2, '0')).join(', ');
        lines.push(`  /* #${String(i).padStart(3, '0')} GBK 0x${gbk} */ { ${hex} },`);
      }
      lines.push('};', '');
      return lines.join('\n');
    }
  }

  return { SECTIONS, WqxCcgFont };
});
