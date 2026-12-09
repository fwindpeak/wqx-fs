#!/usr/bin/env node
/**
 * 自动化端到端验证脚本：
 * 1. 验证 nc2000 / fc42 / nc2600 / nc3000 / tc1000 五款真实 ROM 的完整只读挂载与目录解析
 * 2. 验证 /sysdir/CCG.BIN 提取与 GBK 16x16 / 12x12 字库导出
 * 3. 验证全链路写回闭环：新建中文目录 -> 导入小文件(<48KB) -> 导入大文件(>64KB 触发单级间接块) -> 删除文件 -> 重新从零挂载并校验字节一致 + NAND ECC/XOR/16-bit 校验和全部通过
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WqxNand = require('../src/wqx-nand.js');
const { WqxFileSystem } = require('../src/wqx-fs.js');
const { WqxCcgFont } = require('../src/wqx-ccg.js');

const romsDir = process.argv[2] || path.resolve(process.cwd(), 'roms');

function loadRom(filePath) {
  const buf = fs.readFileSync(filePath);
  return filePath.endsWith('.gz') ? new Uint8Array(zlib.gunzipSync(buf)) : new Uint8Array(buf);
}

const models = [
  ['nc2000', 'nc2000.nor', 'nc2000.nand'],
  ['fc42',   'fc42.nor',   'fc42.nand'],
  ['nc2600', 'nc2600.nor', 'nc2600.nand.gz'],
  ['nc3000', 'nc3000.nor', 'nc3000.nand.gz'],
  ['tc1000', 'tc1000.nor', 'tc1000.nand.gz'],
];

let tested = 0;

for (const [name, norFile, nandFile] of models) {
  const norPath = path.join(romsDir, norFile);
  const nandPath = path.join(romsDir, nandFile);
  if (!fs.existsSync(norPath) || !fs.existsSync(nandPath)) {
    console.log(`[SKIP] ${name}: 未找到 ${norPath} 或 ${nandPath}`);
    continue;
  }

  const nor = loadRom(norPath);
  const nand = loadRom(nandPath);
  const wqx = new WqxFileSystem(nor, nand);
  const stats = wqx.getStats();
  const rootList = wqx.listDirectory(0);

  assert.ok(rootList.length > 0, `${name}: 根目录为空`);
  assert.ok(rootList.some((e) => e.name === 'sysdir'), `${name}: 根目录缺少 sysdir`);

  console.log(
    `[PASS READ] ${name.padEnd(6)} | sig="${stats.signature}" | sec=${stats.sectorSize}B | userStart=0x${stats.userStart.toString(16)} | inodes=${stats.activeInodes} | root=${rootList.length} | free=${stats.userFreeBlocks} blks`
  );

  // 验证 CCG.BIN 提取与字库解析（若存在）
  const ccgIno = wqx.findByPath('/sysdir/CCG.BIN');
  if (ccgIno) {
    const ccgBytes = wqx.readFile(ccgIno.id);
    assert.ok(ccgBytes.length >= 0x124000, `${name}: CCG.BIN 大小异常 ${ccgBytes.length}`);
    if (name === 'nc2000') {
      const font = new WqxCcgFont(ccgBytes);
      const exp16 = font.exportLinearGbkFont(16);
      const exp12 = font.exportLinearGbkFont(12);
      assert.equal(exp16.populated, 22318, '16x16 GBK 导出字数应为 22318');
      assert.equal(exp12.populated, 21748, '12x12 GBK 导出字数应为 21748');
      console.log(`  [PASS FONT] ${name} CCG.BIN (${ccgBytes.length} B) -> 16x16=${exp16.populated}, 12x12=${exp12.populated}`);
    }
  }

  // 验证全链路写入 -> 重新挂载 -> 校验 ECC/XOR/Checksum
  if (stats.userFreeBlocks >= 10) {
    const newDirId = wqx.createDirectory(0, '测试目录');
    const smallPayload = new Uint8Array(12345);
    for (let i = 0; i < smallPayload.length; i++) smallPayload[i] = (i * 37 + 13) & 0xff;
    const bigPayload = new Uint8Array(70000); // > 48KB，强制触发单级间接块
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 19 + 7) & 0xff;

    wqx.importFile(newDirId, 'small.txt', smallPayload);
    const bigId = wqx.importFile(newDirId, 'big_ind.bin', bigPayload);
    const tmpId = wqx.importFile(newDirId, 'to_del.txt', new Uint8Array([1, 2, 3, 4]));
    wqx.deleteEntry(newDirId, tmpId);

    // 用修改后的 NOR & NAND 重新实例化，验证持久化完整性
    const remount = new WqxFileSystem(wqx.nor, wqx.nand);
    const dirIno = remount.findByPath('/测试目录');
    assert.ok(dirIno, `${name}: 重新挂载后未找到 /测试目录`);
    const subEntries = remount.listDirectory(dirIno.id);
    assert.equal(subEntries.length, 2, `${name}: 子目录应剩 2 个文件`);

    const smallRead = remount.readFile(remount.findByPath('/测试目录/small.txt').id);
    const bigRead = remount.readFile(remount.findByPath('/测试目录/big_ind.bin').id);
    assert.deepEqual(smallRead, smallPayload, `${name}: small.txt 读写内容不一致`);
    assert.deepEqual(bigRead, bigPayload, `${name}: big_ind.bin（含间接块）读写内容不一致`);

    // 校验写入的 NAND 物理块 ECC / XOR / 16-bit 块校验和
    const bigIno = remount.inodes.get(bigId);
    const checkBlks = [...remount.getInodeDataBlocks(bigIno), bigIno.ptrs[3]];
    for (const cb of checkBlks) {
      const pb = remount.chipToPhysBlock(cb);
      const v = WqxNand.verifyPhysicalBlock(remount.nand, pb);
      assert.equal(v.valid, true, `${name}: chipBlk=0x${cb.toString(16)} 校验失败: ${v.reason}`);
    }
    console.log(`  [PASS WRITE] ${name} 新建目录/小文件/70KB间接块文件/删除/重挂载/ECC校验 全部通过`);
  }

  tested++;
}

assert.ok(tested > 0, '未找到任何可测试 ROM 文件');
console.log(`\n全部 ${tested} 款真实 ROM 端到端读写与校验测试通过！`);
