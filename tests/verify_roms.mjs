#!/usr/bin/env node
/**
 * 自动化端到端验证脚本：
 * 1. 验证 nc2000 / fc42 / nc2600 / nc3000 / tc1000 五款真实 ROM 的完整挂载与目录解析
 * 2. 验证 /sysdir/CCG.BIN 提取与 GBK 16x16 / 12x12 字库导出
 * 3. 验证完整 CRUD 写回闭环：新建目录 -> 导入小/大文件 -> 原地编辑内容 -> 重命名 -> 目录按文件名排序写回 -> 递归删除 -> 重挂载校验 + ECC/XOR/16-bit 块校验和
 * 4. 验证模拟器格式兼容：WQX2KUTIL 半页交换 NOR、full_chip 整片 NAND、.zip/.lavadevice 压缩包读写往返
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WqxNand = require('../src/wqx-nand.js');
const WqxArchive = require('../src/wqx-archive.js');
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
  const rootList = wqx.listDirectory(0, { sortBy: 'raw' });

  assert.ok(rootList.length > 0, `${name}: 根目录为空`);
  assert.ok(rootList.some((e) => e.name === 'sysdir'), `${name}: 根目录缺少 sysdir`);

  console.log(
    `[PASS READ] ${name.padEnd(6)} | sig="${stats.signature}" | norFmt=${stats.norFormat} | sec=${stats.sectorSize}B | userStart=0x${stats.userStart.toString(16)} | inodes=${stats.activeInodes} | root=${rootList.length} | free=${stats.userFreeBlocks} blks`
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

  // 验证完整 CRUD + 重命名 + 目录排序写回 + 递归删除 + ECC 校验
  if (stats.userFreeBlocks >= 12) {
    const newDirId = wqx.createDirectory(0, '测试目录');
    const smallPayload = new Uint8Array(12345);
    for (let i = 0; i < smallPayload.length; i++) smallPayload[i] = (i * 37 + 13) & 0xff;
    const bigPayload = new Uint8Array(70000); // > 48KB，触发单级间接块
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 19 + 7) & 0xff;

    const zId = wqx.importFile(newDirId, 'z_file.txt', smallPayload);
    const bigId = wqx.importFile(newDirId, 'big_ind.bin', bigPayload);
    const aId = wqx.importFile(newDirId, 'a_old.txt', new Uint8Array([1, 2, 3, 4]));

    // 重命名 a_old.txt -> a_new.txt
    wqx.renameEntry(newDirId, aId, 'a_new.txt');

    // 原地更新 a_new.txt 内容（保留原 inodeId）
    const updatedPayload = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x21]);
    wqx.updateFileContent(aId, updatedPayload);

    // 验证写入前的原始磁盘顺序为 z_file.txt, big_ind.bin, a_new.txt
    const beforeSort = wqx.listDirectory(newDirId, { sortBy: 'raw' }).map((e) => e.name);
    assert.deepEqual(beforeSort, ['z_file.txt', 'big_ind.bin', 'a_new.txt'], `${name}: 原始顺序不符`);

    // 按文件名 A->Z 排序并写回目录 NAND 块
    wqx.sortAndWriteDirectory(newDirId, { mode: 'name-asc', dirsFirst: true });

    // 重新挂载验证持久化完整性与磁盘顺序
    const remount = new WqxFileSystem(wqx.nor, wqx.nand);
    const dirIno = remount.findByPath('/测试目录');
    assert.ok(dirIno, `${name}: 重新挂载后未找到 /测试目录`);
    const afterSort = remount.listDirectory(dirIno.id, { sortBy: 'raw' }).map((e) => e.name);
    assert.deepEqual(afterSort, ['a_new.txt', 'big_ind.bin', 'z_file.txt'], `${name}: 排序写回后磁盘顺序不符`);

    // 验证内容一致
    assert.deepEqual(remount.readFile(remount.findByPath('/测试目录/a_new.txt').id), updatedPayload, `${name}: 原地更新内容不一致`);
    assert.deepEqual(remount.readFile(remount.findByPath('/测试目录/z_file.txt').id), smallPayload, `${name}: z_file.txt 不一致`);
    assert.deepEqual(remount.readFile(remount.findByPath('/测试目录/big_ind.bin').id), bigPayload, `${name}: big_ind.bin 不一致`);

    // 校验目录块与间接块文件物理块 ECC / XOR / 16-bit 块校验和
    const bigIno = remount.inodes.get(bigId);
    const checkBlks = [...remount.getInodeDataBlocks(dirIno), ...remount.getInodeDataBlocks(bigIno), bigIno.ptrs[3]];
    for (const cb of checkBlks) {
      const pb = remount.chipToPhysBlock(cb);
      const v = WqxNand.verifyPhysicalBlock(remount.nand, pb);
      assert.equal(v.valid, true, `${name}: chipBlk=0x${cb.toString(16)} 校验失败: ${v.reason}`);
    }

    // 验证拖拽移动（moveEntry）：创建子目录并移入 a_new.txt
    const subDirId = remount.createDirectory(dirIno.id, '子目录');
    const aNewIno = remount.findByPath('/测试目录/a_new.txt');
    remount.moveEntry(dirIno.id, aNewIno.id, subDirId);
    assert.equal(remount.findByPath('/测试目录/a_new.txt'), null, `${name}: 移动后原路径应不存在`);
    assert.ok(remount.findByPath('/测试目录/子目录/a_new.txt'), `${name}: 移动后目标路径应存在`);

    // 验证全盘整体排序（sortAllUserDirectories）与容量可视化报告（getStorageReport）
    const globalSortRes = remount.sortAllUserDirectories({ mode: 'name-asc', dirsFirst: true });
    assert.ok(globalSortRes.sortedDirs >= 2, `${name}: 全盘整体排序至少应处理 2 个目录`);
    const report = remount.getStorageReport();
    assert.equal(report.blockStates.length, remount.totalNandBlocks, `${name}: 容量位图块数不匹配`);
    assert.equal(report.systemBlocks + report.userUsedBlocks + report.userFreeBlocks, report.totalBlocks, `${name}: 容量块数统计之和不相等`);
    assert.ok(report.topFiles.length > 0 && report.rootBreakdown.length > 0, `${name}: 容量排行不应为空`);

    // 验证递归删除非空目录
    remount.deleteEntry(0, dirIno.id, { recursive: true });
    const afterDel = new WqxFileSystem(remount.nor, remount.nand);
    assert.equal(afterDel.findByPath('/测试目录'), null, `${name}: 递归删除后目录仍存在`);

    console.log(`  [PASS CRUD+SORT] ${name} 新建/重命名/原地编辑/移动/全盘排序/容量报告/递归删除/ECC校验 全部通过`);
  }

  // 在 nc2000 上额外验证模拟器格式（WQX2KUTIL 半页交换、full_chip 整片 NAND、.lavadevice ZIP 往返）
  if (name === 'nc2000') {
    // 1. WQX2KUTIL 半页交换 NOR 往返
    const swappedNor = WqxArchive.swapNorHalfBanks(nor);
    const wqxSwapped = new WqxFileSystem(swappedNor, nand);
    assert.equal(wqxSwapped.norFormat, 'wqx2kutil', '应自动识别 WQX2KUTIL 半页交换 NOR 格式');
    const reExportedWqx2k = wqxSwapped.exportNor('wqx2kutil');
    assert.deepEqual(reExportedWqx2k, swappedNor, 'WQX2KUTIL NOR 无损导出不一致');

    // 2. full_chip 整片 NAND（含 33,792B nand0 前缀）往返
    const synthNand0 = WqxArchive.synthesizeNand0('ggv nc2000');
    const fullChipNand = new Uint8Array(synthNand0.length + nand.length);
    fullChipNand.set(synthNand0, 0);
    fullChipNand.set(nand, synthNand0.length);
    const wqxFull = new WqxFileSystem(nor, fullChipNand);
    assert.equal(wqxFull.nandLayout, 'full_chip', '应自动识别 full_chip 整片 NAND');
    assert.deepEqual(wqxFull.exportNand('full_chip'), fullChipNand, 'full_chip 整片 NAND 导出不一致');

    // 3. .lavadevice / .zip 压缩包读写往返
    const plistBytes = new TextEncoder().encode('<plist><dict><key>model</key><string>nc2000</string></dict></plist>');
    const lavaZip = await WqxArchive.createZip([
      { name: 'Info.plist', bytes: plistBytes },
      { name: 'nor.bin', bytes: swappedNor },
      { name: 'user.nand', bytes: nand },
      { name: 'nand0.bin', bytes: synthNand0 },
    ], { compress: false });
    const parsed = await WqxArchive.parseFirmwareBundle([{ name: 'nc2000.lavadevice', bytes: lavaZip }]);
    assert.equal(parsed.sourceArchiveType, 'lavadevice');
    assert.equal(parsed.extraArchiveEntries.length, 1);
    assert.equal(parsed.extraArchiveEntries[0].name, 'Info.plist');
    const wqxFromZip = new WqxFileSystem(parsed.norBytes, parsed.nandBytes, { nand0: parsed.nand0Bytes });
    assert.equal(wqxFromZip.norFormat, 'wqx2kutil');
    assert.ok(wqxFromZip.findByPath('/sysdir/CCG.BIN'), '从 .lavadevice 解包挂载后应可读到 CCG.BIN');
    console.log('  [PASS EMULATOR] WQX2KUTIL 半页交换 NOR / full_chip 整片 NAND / .lavadevice 压缩包往返 全部通过');
  }

  tested++;
}

assert.ok(tested > 0, '未找到任何可测试 ROM 文件');
console.log(`\n全部 ${tested} 款真实 ROM 与模拟器格式端到端验证通过！`);
