/**
 * GBK 编解码器（纯前端零依赖，兼容浏览器与 Node.js）
 * - 解码直接使用内置 TextDecoder('gbk')
 * - 编码在首次调用时通过 TextDecoder('gbk') 遍历 0x8140..0xFEFE 动态构建精准 Unicode -> GBK 映射表
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WqxGbk = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const gbkDecoder = new TextDecoder('gbk');
  let unicodeToGbkMap = null;

  function ensureEncodeMap() {
    if (unicodeToGbkMap) return unicodeToGbkMap;
    const map = new Map();
    const pair = new Uint8Array(2);
    for (let hi = 0x81; hi <= 0xfe; hi++) {
      for (let lo = 0x40; lo <= 0xfe; lo++) {
        if (lo === 0x7f) continue;
        pair[0] = hi;
        pair[1] = lo;
        const ch = gbkDecoder.decode(pair);
        if (ch.length === 1 && ch.charCodeAt(0) !== 0xfffd) {
          const cp = ch.charCodeAt(0);
          if (!map.has(cp)) {
            map.set(cp, (hi << 8) | lo);
          }
        }
      }
    }
    unicodeToGbkMap = map;
    return map;
  }

  function decodeGbk(bytes) {
    if (!bytes || bytes.length === 0) return '';
    return gbkDecoder.decode(bytes);
  }

  function decodeName14(buf, offset) {
    let end = 0;
    while (end < 14) {
      const b = buf[offset + end];
      if (b === 0x00 || b === 0xff) break;
      end++;
    }
    if (end === 0) return '';
    return gbkDecoder.decode(buf.subarray(offset, offset + end));
  }

  function encodeGbk(str) {
    const map = ensureEncodeMap();
    const out = [];
    for (let i = 0; i < str.length; i++) {
      const cp = str.charCodeAt(i);
      if (cp < 0x80) {
        out.push(cp);
      } else {
        const gbk = map.get(cp);
        if (gbk !== undefined) {
          out.push((gbk >> 8) & 0xff, gbk & 0xff);
        } else {
          out.push(0x3f); // '?'
        }
      }
    }
    return new Uint8Array(out);
  }

  function encodeName14(name) {
    const raw = encodeGbk(name);
    if (raw.length > 14) {
      throw new Error(`文件名 GBK 编码长度超过 14 字节（当前 ${raw.length} 字节）：${name}`);
    }
    const out = new Uint8Array(14);
    out.fill(0xff);
    out.set(raw, 0);
    if (raw.length < 14) {
      out[raw.length] = 0x00;
    }
    return out;
  }

  return {
    decodeGbk,
    decodeName14,
    encodeGbk,
    encodeName14,
    ensureEncodeMap,
  };
});
