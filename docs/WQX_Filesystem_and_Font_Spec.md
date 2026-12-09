# 文曲星（NC2000 / FC42 / NC2600 / NC3000 / TC1000）文件系统与字体格式逆向技术文档

本文档基于开源模拟器仓库 [NC2000-wasm](https://github.com/fwindpeak/NC2000-wasm.git)、校验工具 [wqx-nand-converter](https://github.com/fwindpeak/wqx-nand-converter)，以及对 `nc2000`、`fc42`、`nc2600`、`nc3000`、`tc1000` 五款真实 ROM（`.nor` / `.nand` / `.nand0`）与 6502 固件代码（Bank 5）的实测逆向整理而成，供后续继续研究、移植解析器或开发前后端工具时直接查阅。

## 1. 整体存储架构与机型实测参数

文曲星 NC/FC/TC 系列采用 **NOR Flash + NAND Flash 混合存储架构**：

* **NOR Flash（512 KB 或 1024 KB）**：按 32 KB（`0x8000`）划分为 16 或 32 个 Bank。低 Bank 存放 6502 操作系统、词典核心代码与驱动（其中 Bank 5 包含文件系统核心逻辑）；高 Bank 存放文件系统元数据（Superblock 超级块、NAND 块分配位图、Inode 表，1 MB NOR 机型还额外存放 FTL 块映射表）。

* **NAND Flash（32 MB 或 64 MB）**：存放实际文件数据与目录数据块（如 `/sysdir/CCG.BIN`、词典库、LAVA 程序、电子书等）。

* **`.nand0` 文件（33,792 字节 = 2 个物理块）**：对应 NAND 芯片最开头的 **Chip Block 0 与 Chip Block 1**（其中 Page 1 偏移 `0x210` 存有 `"ggv nc2000"` 等引导签名）。主 `.nand` 文件从 **Chip Block 2** 开始存储，因此主 `.nand` 文件中的物理块索引与芯片块号满足 `phys_blk = chip_blk - 2`。

### CPU 地址与 `.nor` 文件偏移的交换映射

根据 `NC2000-wasm/mem.cpp`，6502 CPU 切换 32 KB NOR Bank 时，前后 16 KB 在内存地址空间中呈交叉映射（这直接决定了 Superblock 页表中 CPU 地址如何换算为 `.nor` 文件偏移）：

| CPU 地址空间 | 对应当前 Bank 内文件偏移 | 换算公式 | 
| ----- | ----- | ----- | 
| `$8000 ~ $BFFF` | `0x0000 ~ 0x3FFF` | `bank_offset = cpu_addr - 0x8000` | 
| `$4000 ~ $7FFF` | `0x4000 ~ 0x7FFF` | `bank_offset = cpu_addr` | 

### 五款真实 ROM 实测参数对照表

| 机型 | NOR 大小（Bank 数） | NOR 擦除扇区 | Superblock 位置 | 签名字符串 | `user_start` | NAND 有效块数 | 系统区 LBN 范围 | 活跃 Inode 数 | 
| ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | 
| `nc2000` | 512 KB（16） | 2 KB (`0x0800`) | Bank 14 `+0x0000` | `ggv nc2000` | `0x05B4` | 2048 | `0x0002..0x05B3` | 208 | 
| `fc42` | 512 KB（16） | 2 KB (`0x0800`) | Bank 13 `+0x2000` | `ggv nc2010` | `0x0200` | 2048 | `0x0003..0x01D7` | 422 | 
| `nc2600` | 512 KB（16） | 2 KB (`0x0800`) | Bank 13 `+0x1800` | `ggv nc2010` | `0x066E` | 2046 | `0x0002..0x066D` | 172 | 
| `nc3000` | 1024 KB（32） | 4 KB (`0x1000`) | Bank 30 `+0x6000` | `ggv nc3000` | `0x0C71` | 4094 | `0x0002..0x0C70` | 304 | 
| `tc1000` | 1024 KB（32） | 4 KB (`0x1000`) | Bank 30 `+0x0000` | `ggv tc1000` | `0x06EF` | 2046 | `0x0002..0x06EE` | 48 | 

## 2. NAND Flash 物理结构与校验算法

参考 `wqx-nand-converter/src/core/wqxNand.ts` 与 `NC2000-wasm/nand.cpp`：

* **页（Page）**：`528` 字节 = `512` 字节数据区 + `16` 字节 OOB（Out-Of-Band）冗余区。

* **块（Block）**：`32` 页 = `16,896` 字节物理块（有效数据 `16,384` 字节 = 16 KB）。

* **Raw `.nand` vs WqxFixer 格式**：标准裸镜像大小为 `16896 × N` 字节；部分经 WqxFixer 处理的镜像末尾可能多出 2 字节（`16896 × N + 2`），读取块数时应使用 `Math.floor(fileSize / 16896)`。

### 16 字节 OOB 字段布局

| OOB 偏移 | 长度 | 说明 | 
| ----- | ----- | ----- | 
| `0..1` | 2 B | 逻辑块号 **LBN**（uint16 LE）。仅在系统区块（`chip_blk < user_start`）的第 0 页有值；用户区或空闲块通常为 `0xFFFF`。 | 
| `2..5` | 4 B | 保留 / 坏块标记区（正常块全为 `0xFF`）。 | 
| `6..8` | 3 B | **24-bit ECC** 校验码（由 `calEccCheck(page512)` 对该页 512 字节数据计算生成）。 | 
| `9` | 1 B | 有效页标记：写入数据的有效页为 `0xAA`，未写入页为 `0xFF`。 | 
| `10` | 1 B | **XOR 校验字节**：该页前 512 字节逐字节异或的结果（`calXorSum`）。 | 
| `11..12` | 2 B | 保留（通常 `0xFF`）。 | 
| `13` | 1 B | 仅在每个块最后一页（Page 31）使用：版本/磨损控制字节。 | 
| `14..15` | 2 B | 仅在每个块最后一页（Page 31）使用：**16-bit 块校验和**（uint16 LE），等于该 16,896 字节物理块中前 `16,894` 字节的逐字节无符号累加和的低 16 位。 | 

### 写回 NAND 块的校验步骤

向 `.nand` 写入任意 16 KB 逻辑块时，必须严格按以下顺序生成 OOB，否则真机或模拟器开机自检会报错或丢文件：

1. 将 16,384 字节切分为 32 页（每页 512 字节）。

2. 为每页填充 16 字节 OOB（先初始化为 `0xFF`）：

   * 若为系统区块且为 Page 0，写入 `OOB[0..1] = LBN (LE)`；用户区块保持 `0xFF, 0xFF`。

   * 计算并写入 `OOB[6..8]`（24-bit ECC，算法同 `wqxNand.ts` 中的 `calEccCheck`）。

   * 写入 `OOB[9] = 0xAA`。

   * 写入 `OOB[10] = xor_all_512_bytes`。

3. 全部 32 页写入完毕后，对整个块的 `0..16893` 字节求和取低 16 位，写入 Page 31 的 `OOB[14..15]`（uint16 LE）。

## 3. NOR Flash 文件系统元数据详解

### 3.1 Superblock（超级块）定位规则

Superblock **并不固定在某个 Bank 的 `+0x0000`**，因为文曲星在 NOR Flash 中使用 **5 扇区环形日志区** 来做磨损均衡，每次超级块更新后会轮转写入下一个擦除扇区（例如 `fc42` 落在 Bank 13 `+0x2000`，`nc2600` 落在 Bank 13 `+0x1800`，`nc3000` 落在 Bank 30 `+0x6000`）。

**正确定位方式**：按 `0x0800`（2 KB）步长扫描整个 `.nor` 文件，匹配起始 4 字节为 ASCII `"ggv "`（`67 67 76 20`）的扇区。

### 3.2 Superblock 字段结构

| 偏移 | 长度 | 说明 | 
| ----- | ----- | ----- | 
| `+0x00..0x0F` | 16 B | 机型签名字符串，如 `"ggv nc2000"`、`"ggv nc2010"`、`"ggv nc3000"`、`"ggv tc1000"`，右侧补 `0xFF`。 | 
| `+0x10` | 1 B | 有效标志 `0xAA`。 | 
| `+0x11..0x12` | 2 B | **`user_start`**（uint16 LE）：用户区起始芯片块号（`< user_start` 为系统区，走 LBN 映射；`>= user_start` 为用户区，直接按物理块寻址）。 | 
| `+0x13..0x14` | 2 B | NAND 块字节大小配置（`0x4000` = 16 KB，LE 为 `00 40`）。 | 
| `+0x220..0x22E` | 15 B | **5 个元数据环形扇区表**：前 5 字节为 Bank 号，后 10 字节为 5 个 uint16 LE CPU 地址（512 KB NOR 步长 `0x0800`：`8000, 8800, 9000, 9800, A000`；1 MB NOR 步长 `0x1000`：`4000, 5000, 6000, 7000, 8000`）。 | 
| `+0x22F..0x261` | 51 B（512 KB 机型） | **17 个 Inode 扇区页表**（512 KB NOR 机型）：17 字节 Bank 号 + 34 字节 CPU 地址（`Bank N` 的 `$A800,$B000,$B800` 与 `Bank N+1` 的 `$4000..$A800`）。 | 

### 3.3 NAND 块分配位图（Bitmap）与 FTL 表

* **NAND 块分配位图**：位于 5 扇区元数据环形区中紧邻 Superblock 的有效全零起始扇区（例如 `nc2000` 在 Bank 14 `+0x0800`，`fc42` 在 Bank 13 `+0x0000`，`nc2600` 在 Bank 13 `+0x2000`，`nc3000` 在 Bank 30 `+0x7000`，`tc1000` 在 Bank 30 `+0x4000`）。

  * 编码规则：**`0` 表示已分配，`1` 表示空闲**（适配 NOR Flash 只能将 `1` 编程为 `0` 的物理特性）。

  * 大小：2048 块机型占用前 256 字节，4096 块机型占用前 512 字节。

* **1 MB NOR 机型的 FTL 映射表**：在 `nc3000` / `tc1000` 的 Bank 30 `+0x1000..0x2FFF` 中存有以 `0xFFAA` 开头的 uint16 LE 数组，记录逻辑块到物理块的映射关系。

## 4. Inode 表与目录树结构

### 4.1 活跃 Inode 扇区识别（关键跨机型差异）

Inode 存放在 NOR Flash 的 Inode 扇区中，每个 Inode 占 **32 字节**：

* **扇区大小判定**：

  * 512 KB NOR 机型（`nc2000`、`fc42`、`nc2600`）：`sector_size = 0x0800`（2 KB），每扇区含 **64** 个 32 B Inode 槽位。

  * 1024 KB NOR 机型（`nc3000`、`tc1000`）：`sector_size = 0x1000`（4 KB），每扇区含 **128** 个 32 B Inode 槽位。

* **扇区有效标记**：每个活跃 Inode 扇区的**第 0 个槽位末尾 2 字节（扇区偏移 `+0x001E..0x001F`）恒为 `0xA8 0xA8`**。

  * **易错点**：在 1 MB NOR 机型（4 KB 扇区）中，只有扇区开头 `+0x001E` 有 `0xA8A8`，后半个 2 KB（`+0x081E`）为 `0xFFFF`！如果错误地按 2 KB 步长筛选 `0xA8A8`，会直接漏掉后半扇区（包括 `nc3000` 位于 Bank 31 `+0x5800` 的根目录 Inode 0）。

### 4.2 32 字节 Inode 逐字节定义

| 偏移 | 长度 | 字段名 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `0..1` | 2 B | `inode_id` | uint16 LE。`0x0000` 为根目录 `/`，`0x0001` 为 `/sysdir`，`0xFFFF` 表示空槽位。 | 
| `2..3` | 2 B | `mode` | uint16 LE 权限与类型属性。常见值：`0xBFF7`（根目录）、`0x80BA`（系统目录）、`0xFFFF`（普通用户目录）、`0x808A`（系统只读文件，如 `CCG.BIN`）、`0xD0CF` / `0xEFEF`（普通用户文件）。 | 
| `4` | 1 B | `state` | **状态字节（NOR 写时复制状态机）**：`0xC0` = 当前唯一活跃版本；`0x40` = 已被新版本取代的旧记录（将 bit 7 从 1 编程为 0）；`0x00` = 已删除记录。 | 
| `5..7` | 3 B | `ctime` | 创建日期 `[year_off, month, day]`（如系统出厂文件为 `79 00 00`，用户文件如 `90 06 11`）。 | 
| `8..10` | 3 B | `mtime` | 修改日期 `[year_off, month, day]`。 | 
| `11..13` | 3 B | `reserved` | 保留 / 时间扩展（通常 `0x00` 或 `0xFF`）。 | 
| `14..15` | 2 B | `full_blocks` | uint16 LE：完整占用的 16 KB 数据块数量。根目录或部分动态目录该值为 `0xFFFF`。 | 
| `16..17` | 2 B | `tail_bytes` | uint16 LE：最后一个非满块中的有效字节数（`0..16383`）。文件总字节数 = `full_blocks * 16384 + tail_bytes`。 | 
| `18..23` | 6 B | `direct[0..2]` | 3 个 uint16 LE **直接块指针**（芯片块号，未使用为 `0xFFFF`），覆盖前 48 KB 数据。 | 
| `24..25` | 2 B | `indirect1` | uint16 LE **单级间接块指针**。当文件超过 3 块（> 48 KB）时，该块存放连续的 uint16 LE 数据块号列表（单块最多索引 8,192 个块 = 128 MB）。例如 `nc2000` 的 `CCG.BIN`（74 块）：`direct = [0x0003, 0x0004, 0x0005]`，`indirect1 = 0x004D`，索引剩余 71 块。 | 
| `26..29` | 4 B | `indirect2..3` | 保留 / 扩展间接指针（通常 `0xFFFF`）。 | 
| `30..31` | 2 B | `sector_tag` | 仅槽位 0 写入 `0xA8 0xA8` 作为扇区有效标记；槽位 1..N 保持 `0xFF 0xFF`。 | 

### 4.3 16 字节目录项结构

目录文件本身的内容由若干个 16 KB 数据块组成，内部按 **16 字节** 为一个目录项顺序排列：

| 偏移 | 长度 | 字段名 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `0..1` | 2 B | `inode_id` | uint16 LE，指向对应文件或子目录的 Inode 编号。若为 `0x0000` 或 `0xFFFF`，表示已删除或空闲目录项，遍历时跳过。 | 
| `2..15` | 14 B | `name` | GBK 编码的文件名（最多 14 字节），不足部分以 `0x00` 或 `0xFF` 填充。 | 

**目录类型判定**：解析时若 `mode` 为 `0xBFF7`、`0x80BA`、`0xFFFF`（或 `full_blocks == 0xFFFF`），且其数据块符合 16 字节合法目录项结构，即可判定为目录节点；其余为普通文件节点。

## 5. 系统区与用户区寻址规则（LBN vs 物理块）

这是逆向中最容易导致“文件全部错乱”的核心机制。给定 Inode 或间接块中的芯片块号 `chip_blk`：

1. **系统区（`chip_blk < user_start`）**：

   * 先扫描整个 `.nand` 所有物理块的第 0 页 OOB：若 `OOB[9] == 0xAA` 且 `LBN = OOB[0] | (OOB[1] << 8)` 不等于 `0xFFFF`，建立映射 `lbn_map[LBN] = phys_blk`。

   * 读取时直接通过 `phys_blk = lbn_map[chip_blk]` 定位物理块（兼容系统区磨损均衡与坏块重映射）。

2. **用户区（`chip_blk >= user_start`）**：

   * 用户区物理块 OOB 的 `0..1` 通常为 `0xFFFF`，不使用 LBN 映射，而是直接线性映射到主 `.nand` 文件中的物理块：
     `phys_blk = chip_blk - 2`（因为 Chip Block 0、1 位于 `.nand0` 中）。

实测五款 ROM（包括 `fc42` 中 `phys_blk 0` 为空且 `LBN` 从 `0x0003` 开始的特殊情况），采用上述两段式寻址后，所有系统文件（如 `CCG.BIN`）与用户文件（`.lav`、`.txt`、`.ini`）均 100% 精准无误。

## 6. 6502 Bank 5 固件关键例程索引（`nc2000.nor`）

在 `nc2000.nor` 的 Bank 5（文件偏移 `0x028000 ~ 0x02FFFF`）中实现了完整的文件系统驱动。以下为已定位的关键特征地址，后续可使用 6502 反汇编器直接从这些入口深入分析：

| CPU 地址 | Bank 5 内偏移 | `.nor` 绝对偏移 | 关键指令特征 / 功能定位 | 
| ----- | ----- | ----- | ----- | 
| `$992F` | `0x192F` | `0x02992F` | `LDA #$A8` — Inode 扇区 `0xA8A8` 标记扫描与写入入口 | 
| `$9A59` | `0x1A59` | `0x029A59` | `AND #$C0 / CMP #$C0` — Inode 状态位（`0xC0` 活跃态）校验 | 
| `$9AB7` | `0x1AB7` | `0x029AB7` | `LDA #$A8` — Inode 扇区初始化/回收（GC）相关逻辑 | 
| `$9CEC` | `0x1CEC` | `0x029CEC` | 引用 `0x0220` — 读取 Superblock `+0x0220` 扇区页表 | 
| `$B29F` | `0x329F` | `0x02B29F` | `"ggv "` 字符串常量 — Superblock 签名校验例程 | 
| `$BCFE` | `0x3CFE` | `0x02BCFE` | `"ggv "` 字符串常量 — 格式化/重建 Superblock 例程 | 

## 7. 安全写入文件与常见踩坑清单

若要在前端/脚本中实现向真实 `.nand` + `.nor` **导入文件、删除文件、新建目录** 并保证模拟器可正常启动识别，需严格遵守 NOR Flash 的 **Copy-on-Write（写时复制）** 规则：

1. **分配 NAND 块**：在 NOR 位图扇区中寻找 `bit == 1` 且 `chip_blk >= user_start` 的空闲块，将其对应 bit 清为 `0`。

2. **写入 NAND 数据与 OOB**：按第 2 节规范写入 32 页数据 + ECC + `0xAA` + XOR + Page 31 16-bit 块校验和。若文件 > 48 KB，需额外分配 1 块作为单级间接块，写入后续所有块的 uint16 LE 编号。

3. **更新或新增 Inode**：

   * 修改已有 Inode（如更新目录块指针或覆盖文件）时，先将旧 Inode 的 `state` 字节从 `0xC0` 改为 `0x40`（仅把 bit 7 从 1 写为 0，符合 NOR 特性）。

   * 在活跃 `0xA8A8` 扇区中寻找全 `0xFF` 的 32 B 空槽位，写入新的 `state = 0xC0` Inode 记录。

4. **更新父目录**：在父目录的数据块末尾寻找全 `0xFF` 的 16 B 槽位（或分配新目录块并更新父目录 Inode），写入 `[inode_id (2B LE), GBK_filename (14B)]`。

### 此前实现导致“真实 ROM 全部混乱”的五大根因总结

| 编号 | 错误实现 | 导致后果 | 正确做法 | 
| ----- | ----- | ----- | ----- | 
| 1 | 仅在每个 NOR Bank `+0x0000` 查找 `"ggv "` | 漏掉 `fc42` (`+0x2000`)、`nc2600` (`+0x1800`)、`nc3000` (`+0x6000`) | 按 `0x0800` 步长全盘扫描 `"ggv "` | 
| 2 | 硬编码扫描 Bank 14/15 固定偏移 | `fc42`/`nc2600` 的 Bank 15 是程序数据，误解析出大量乱码 Inode | 仅解析带 `0xA8A8` 标记的活跃 Inode 扇区 | 
| 3 | 按 2 KB 固定步长筛选 `0xA8A8` | 1 MB NOR 机型（`nc3000`/`tc1000`）采用 4 KB 扇区，漏掉后半扇区（丢根目录） | 根据 NOR 大小动态采用 `0x0800` 或 `0x1000` 扇区步长 | 
| 4 | 未区分系统区 LBN 与用户区物理块 | 系统区错位或用户区找不到块，导致读取全乱 | `< user_start` 查 `lbn_map`，`>= user_start` 用 `chip_blk - 2` | 
| 5 | 写入 NAND 时未重算 Page 31 16-bit 块校验和 | 模拟器/真机开机触发块校验失败，拒绝加载 | 每次写块必须重算每页 ECC/XOR 及 Page 31 `OOB[14..15]` | 

## 8. 文曲星字体文件 `CCG.BIN` 完整解析

`/sysdir/CCG.BIN` 在 `nc2000` 中大小为 **1,212,416 字节**（74 个 16 KB 块），集成了全部 ASCII 半角、GB2312/GBK 汉字以及 570 个 16×16 专属图形图标。

### 8.1 `CCG.BIN` 分段偏移表（全部经像素渲染验证）

| 起始偏移 | 结束偏移 | 长度（字节） | 内容说明 | 单字格式与字节数 | 
| ----- | ----- | ----- | ----- | ----- | 
| `0x000000` | `0x0009FF` | 2,560 | **8×16 半角 ASCII**（160 字） | 16 B/字（每行 1 B，高位在左） | 
| `0x001000` | `0x0017FF` | 2,048 | 8×8 半角 ASCII（256 字） | 8 B/字 | 
| `0x001800` | `0x0021FF` | 2,560 | 8×10 半角 ASCII（256 字） | 10 B/字 | 
| `0x002200` | `0x002DFF` | 3,072 | **6×12 半角 ASCII**（256 字） | 12 B/字（每行 1 B，高 6 位有效） | 
| `0x004000` | `0x0117A3` | 55,204 | 多编码 → Unicode 映射表（27,602 项） | 2 B/项（uint16 LE） | 
| `0x014000` | `0x0B74BF` | 668,864 | **16×16 汉字点阵**（`U+4E00..U+9FA5`，共 20,902 字） | 32 B/字（16 行 × 2 B/行，MSB 在左） | 
| `0x0B8000` | `0x113E03` | 376,324 | **12×12 汉字点阵**（`U+4E00..U+9FA5`，共 20,902 字） | 18 B/字（紧凑打包，**每 910 字占 16 KB 块 + 4 B 填充**） | 
| `0x114000` | `0x11FBFF` | 48,128 | **16×16 符号与 570 个图标**（共 1,504 槽位） | 32 B/字；索引 `0..845` 为 GB2312 符号，**`846..1415` 为 570 个 16×16 图标** | 
| `0x120000` | `0x123B9F` | 15,264 | **12×12 GB2312 符号**（848 字） | 18 B/字（紧凑打包） | 
| `0x124000` | `0x124719` | 1,818 | 12×12 扩展小数字/符号（101 字） | 18 B/字 | 

### 8.2 点阵位序与 12×12 特殊对齐公式

* **16×16 点阵（32 字节）**：逐行扫描（`row = 0..15`），每行 2 字节（`b0, b1`），`col = 0..7` 取 `(b0 >> (7 - col)) & 1`，`col = 8..15` 取 `(b1 >> (15 - col)) & 1`。

* **12×12 紧凑点阵（18 字节）**：12×12 = 144 bit = 18 字节，按行优先连续位流存储（不按字节对齐每一行），像素 `(row, col)` 的位索引为 `bit_idx = row * 12 + col`，对应 `(buf[bit_idx >> 3] >> (7 - (bit_idx & 7))) & 1`。

* **12×12 汉字区 16 KB 块对齐（关键！）**：为了避免单字跨 NAND 16 KB 块，文曲星每 **910 个字**（`910 × 18 = 16,380` 字节）后填充 **4 字节** 凑满 `16,384` 字节。因此 Unicode 码点 `cp`（`0x4E00..0x9FA5`）的偏移必须按以下公式计算：

  ```
  idx = cp - 0x4E00
  block_idx, in_block = divmod(idx, 910)
  offset = 0x0B8000 + block_idx * 16384 + in_block * 18
  
  ```

* **570 个 16×16 图标映射**：位于 `0x114000 + (846 + icon_idx) * 32`（即 `0x11AA00` 起），包含电池、信号、喇叭、计算器、日历、时钟、闹钟、表情、扑克牌、麻将、国际象棋、象棋、动物、天气等经典图标。导出供外部 GBK 系统渲染时，可直接映射到 GBK 用户自定义区 **`0xAAA1..0xAFFE`**（共 564 码位，剩余 6 个可顺延至 `0xF8A1..0xF8A6`）。

## 9. 最小可运行参考解析器（Python）

以下脚本已在 `nc2000`、`fc42`、`nc2600`、`nc3000`、`tc1000` 五款真实 ROM 上全部实测通过，可作为后续开发或移植到 TypeScript/JavaScript 的基准蓝本：

```
import struct

def parse_wqx_fs(nor: bytes, nand: bytes):
    n_blks = len(nand) // 16896
    # 1. 全盘按 2KB 步长定位 Superblock
    sb_off = next(o for o in range(0, len(nor), 0x800) if nor[o:o+4] == b"ggv ")
    user_start = struct.unpack_from("<H", nor, sb_off + 17)[0]
    sector_size = 0x1000 if len(nor) >= 1048576 else 0x0800

    # 2. 建立系统区 LBN -> 物理块映射
    lbn_map = {}
    for b in range(n_blks):
        oob = nand[b * 16896 + 512 : b * 16896 + 528]
        if oob[9] == 0xAA:
            lbn = oob[0] | (oob[1] << 8)
            if lbn != 0xFFFF:
                lbn_map[lbn] = b

    def read_blk(chip_blk: int) -> bytes:
        pb = lbn_map[chip_blk] if (chip_blk < user_start and chip_blk in lbn_map) else (chip_blk - 2)
        out = bytearray(16384)
        base = pb * 16896
        for p in range(32):
            out[p*512 : (p+1)*512] = nand[base + p*528 : base + p*528 + 512]
        return bytes(out)

    # 3. 扫描所有活跃 0xA8A8 扇区中的 state == 0xC0 Inode
    inodes = {}
    for off in range(0, len(nor), sector_size):
        if nor[off + 30 : off + 32] != b"\xa8\xa8":
            continue
        for slot in range(sector_size // 32):
            e = nor[off + slot*32 : off + (slot+1)*32]
            if (e[0] == 0xFF and e[1] == 0xFF) or e[4] != 0xC0:
                continue
            ino_id = struct.unpack_from("<H", e, 0)[0]
            mode = struct.unpack_from("<H", e, 2)[0]
            full_blks = struct.unpack_from("<H", e, 14)[0]
            tail_bytes = struct.unpack_from("<H", e, 16)[0]
            ptrs = [struct.unpack_from("<H", e, 18 + i*2)[0] for i in range(6)]
            inodes[ino_id] = (mode, full_blks, tail_bytes, ptrs)

    def read_inode(ino_id: int) -> bytes:
        mode, full_blks, tail_bytes, ptrs = inodes[ino_id]
        if full_blks == 0xFFFF:
            total_blks = sum(1 for p in ptrs[:3] if p != 0xFFFF)
            total_size = total_blks * 16384
        else:
            total_blks = full_blks + (1 if tail_bytes > 0 else 0)
            total_size = full_blks * 16384 + tail_bytes
        blks = [ptrs[i] for i in range(min(3, total_blks)) if ptrs[i] != 0xFFFF]
        if total_blks > 3 and ptrs[3] != 0xFFFF:
            ind = read_blk(ptrs[3])
            for i in range(total_blks - 3):
                bnum = struct.unpack_from("<H", ind, i * 2)[0]
                if bnum != 0xFFFF:
                    blks.append(bnum)
        data = b"".join(read_blk(b) for b in blks)
        return data[:total_size]

    return user_start, inodes, read_inode

```