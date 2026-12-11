# 文曲星（NC2000 / FC42 / NC2600 / NC3000 / TC1000）文件系统与模拟器固件逆向技术文档

本文档基于开源模拟器仓库 [NC2000-wasm](https://github.com/fwindpeak/NC2000-wasm.git)、校验工具 [wqx-nand-converter](https://github.com/fwindpeak/wqx-nand-converter)，以及对 `nc2000`、`fc42`、`nc2600`、`nc3000`、`tc1000` 五款真实 ROM（`.nor` / `.nand` / `.nand0`）与 6502 固件代码（Bank 5）的实测逆向整理而成。

> 字体文件 `/sysdir/CCG.BIN` 与 570 图标格式已拆分为独立文档，请参阅 [WQX_Font_CCG_Spec.md](./WQX_Font_CCG_Spec.md)。

---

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

---

## 2. 模拟器固件格式兼容规范（参考 `NC2000-wasm`）

不同模拟器与转储工具生成的 `.nor` / `.nand` / 打包文件存在多种排布格式，读写时必须正确识别并在导出时保持或按需转换：

### 2.1 NOR 镜像三种排布格式（`NC2000-wasm/nor.cpp` & `comm.cpp`）

| 格式标识 | 说明 | 检测方式 | 归一化 / 导出转换 |
| ----- | ----- | ----- | ----- |
| `PHYSICAL_ORDER` | `NC2000-wasm` 默认物理线性顺序，每 32 KB Bank 线性存储 | 扫描 `"ggv "` Superblock，其 Bank 内偏移命中 `+0x220` 环形表映射地址 | 无需变换（基准格式） |
| `WQX2KUTIL` | `wqx2kutil` 与经典 PC 模拟器格式，每 32 KB Bank 的前后 16 KB（`0x0000..0x3FFF` 与 `0x4000..0x7FFF`）互换 | 线性扫描不命中环形表，执行 `ProcessBinaryRev`（半页交换）后命中 | 读写均执行 32 KB Bank 内 16 KB 半页互换（自逆变换） |
| `TC1000_LEE` | Lee 短/嵌入式 TC1000 格式：Bank 0 为线性顺序，Bank 1..31 为半页交换 | `len >= 0x8002 && nor[0x8000] == 0x60 && nor[0x8001] == 0xEA` | 仅对 `0x8000` 之后的 Bank 1..31 执行 16 KB 半页互换 |

### 2.2 NAND 镜像布局与 `.nand0` 合成（`NC2000-wasm/nand.cpp`）

* **标准分离镜像（`raw`）**：大小 `16896 × N`，从 Chip Block 2 开始；Chip Block 0..1 单独存放在 33,792 字节的 `.nand0` 中（缺失时可按机型签名在偏移 `0x210` 写入 `"ggv nc2000"` / `"ggv nc2010\n"` / `"ggv nc3000"` / `"ggv tc1000"` 自动合成）。
* **WqxFixer 备份（`wqxfixer`）**：大小 `16896 × N + 2`，末尾 2 字节为起始逻辑块号（uint16 LE）。
* **整片模拟器镜像（`full_chip`）**：将 Chip Block 0..1（33,792 B）直接拼接在主 `.nand` 之前，特征为文件偏移 `0x210..0x213` 为 ASCII `"ggv "`。读写时拆出前 33,792 B 作为 `nand0`，主区按 Chip Block 2 起解析，导出整片镜像时重新拼接。

### 2.3 `.lavadevice` / `.zip` 固件容器（`NC2000-wasm/web/src/utils/lavadevice.ts`）

`.lavadevice` 本质为标准 ZIP 归档，内部可包含 `info.plist` / `firmware.json`、NOR（`nor.bin` / `*.nor`）、NAND（优先取 `user*.nand`，其次 `nand.bin` / `*.nand`）、可选 `nand0.bin` / `*.nand0` 等文件。编辑后重新打包导出时，应保留原始条目路径与其余元数据文件（如 `info.plist`），以便直接导回模拟器运行。

---

## 3. NAND Flash 物理结构与校验算法

参考 `wqx-nand-converter/src/core/wqxNand.ts` 与 `NC2000-wasm/nand.cpp`：

* **页（Page）**：`528` 字节 = `512` 字节数据区 + `16` 字节 OOB（Out-Of-Band）冗余区。
* **块（Block）**：`32` 页 = `16,896` 字节物理块（有效数据 `16,384` 字节 = 16 KB）。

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
   * 计算并写入 `OOB[6..8]`（24-bit ECC）。
   * 写入 `OOB[9] = 0xAA`。
   * 写入 `OOB[10] = xor_all_512_bytes`。
3. 全部 32 页写入完毕后，对整个块的 `0..16893` 字节求和取低 16 位，写入 Page 31 的 `OOB[14..15]`（uint16 LE）。

---

## 4. NOR Flash 文件系统元数据详解

### 4.1 Superblock（超级块）定位规则

Superblock **并不固定在某个 Bank 的 `+0x0000`**，因为文曲星在 NOR Flash 中使用 **5 扇区环形日志区** 来做磨损均衡，每次超级块更新后会轮转写入下一个擦除扇区（例如 `fc42` 落在 Bank 13 `+0x2000`，`nc2600` 落在 Bank 13 `+0x1800`，`nc3000` 落在 Bank 30 `+0x6000`）。

**正确定位方式**：在物理线性顺序下，按 `0x0800`（2 KB）步长扫描整个 `.nor` 文件，匹配起始 4 字节为 ASCII `"ggv "`（`67 67 76 20`）的扇区。

### 4.2 Superblock 字段结构

| 偏移 | 长度 | 说明 |
| ----- | ----- | ----- |
| `+0x00..0x0F` | 16 B | 机型签名字符串，如 `"ggv nc2000"`、`"ggv nc2010"`、`"ggv nc3000"`、`"ggv tc1000"`，右侧补 `0xFF`。 |
| `+0x10` | 1 B | 有效标志 `0xAA`。 |
| `+0x11..0x12` | 2 B | **`user_start`**（uint16 LE）：用户区起始芯片块号（`< user_start` 为系统区，走 LBN 映射；`>= user_start` 为用户区，直接按物理块寻址）。 |
| `+0x13..0x14` | 2 B | NAND 块字节大小配置（`0x4000` = 16 KB，LE 为 `00 40`）。 |
| `+0x220..0x22E` | 15 B | **5 个元数据环形扇区表**：前 5 字节为 Bank 号，后 10 字节为 5 个 uint16 LE CPU 地址（512 KB NOR 步长 `0x0800`：`8000, 8800, 9000, 9800, A000`；1 MB NOR 步长 `0x1000`：`4000, 5000, 6000, 7000, 8000`）。 |
| `+0x22F..0x261` | 51 B（512 KB 机型） | **17 个 Inode 扇区页表**（512 KB NOR 机型）：17 字节 Bank 号 + 34 字节 CPU 地址。 |

### 4.3 NAND 块分配位图（Bitmap）与 FTL 表

* **NAND 块分配位图**：位于 5 扇区元数据环形区中紧邻 Superblock 的有效全零起始扇区。
  * 编码规则：**`0` 表示已分配，`1` 表示空闲**（适配 NOR Flash 只能将 `1` 编程为 `0` 的物理特性），字节内按 MSB-first 排列（`bitMask = 1 << (7 - (chipBlk & 7))`）。
  * 大小：2048 块机型占用前 256 字节，4096 块机型占用前 512 字节。
* **1 MB NOR 机型的 FTL 映射表**：在 `nc3000` / `tc1000` 的 Bank 30 `+0x1000..0x2FFF` 中存有以 `0xFFAA` 开头的 uint16 LE 数组，记录逻辑块到物理块的映射关系。

---

## 5. Inode 表与目录树结构

### 5.1 活跃 Inode 扇区识别（关键跨机型差异）

Inode 存放在 NOR Flash 的 Inode 扇区中，每个 Inode 占 **32 字节**：

* **扇区大小判定**：
  * 512 KB NOR 机型（`nc2000`、`fc42`、`nc2600`）：`sector_size = 0x0800`（2 KB），每扇区含 **64** 个 32 B Inode 槽位。
  * 1024 KB NOR 机型（`nc3000`、`tc1000`）：`sector_size = 0x1000`（4 KB），每扇区含 **128** 个 32 B Inode 槽位。
* **扇区有效标记**：每个活跃 Inode 扇区的**第 0 个槽位末尾 2 字节（扇区偏移 `+0x001E..0x001F`）恒为 `0xA8 0xA8`**。
  * **易错点**：在 1 MB NOR 机型（4 KB 扇区）中，只有扇区开头 `+0x001E` 有 `0xA8A8`，后半个 2 KB（`+0x081E`）为 `0xFFFF`，必须按 `sector_size` 步长扫描。

### 5.2 32 字节 Inode 逐字节定义

| 偏移 | 长度 | 字段名 | 说明 |
| ----- | ----- | ----- | ----- |
| `0..1` | 2 B | `inode_id` | uint16 LE。`0x0000` 为根目录 `/`，`0x0001` 为 `/sysdir`，`0xFFFF` 表示空槽位。 |
| `2..3` | 2 B | `mode` | uint16 LE 权限与类型属性：`0xBFF7`（根目录）、`0x80BA`（系统目录）、`0xFFFF`（普通用户目录）、`0x808A`（系统只读文件）、`0xD0CF` / `0xEFEF`（普通用户文件）。 |
| `4` | 1 B | `state` | **状态字节（NOR 写时复制状态机）**：`0xC0` = 当前唯一活跃版本；`0x40` = 已被新版本取代的旧记录；`0x00` = 已删除记录。 |
| `5..7` | 3 B | `ctime` | 创建日期 `[year_off, month, day]`。 |
| `8..10` | 3 B | `mtime` | 修改日期 `[year_off, month, day]`。 |
| `11..13` | 3 B | `reserved` | 保留 / 时间扩展（通常 `0x00` 或 `0xFF`）。 |
| `14..15` | 2 B | `full_blocks` | uint16 LE：完整占用的 16 KB 数据块数量。根目录或部分动态目录该值为 `0xFFFF`。 |
| `16..17` | 2 B | `tail_bytes` | uint16 LE：最后一个非满块中的有效字节数（`0..16383`）。文件总字节数 = `full_blocks * 16384 + tail_bytes`。 |
| `18..23` | 6 B | `direct[0..2]` | 3 个 uint16 LE **直接块指针**（芯片块号，未使用为 `0xFFFF`），覆盖前 48 KB 数据。 |
| `24..25` | 2 B | `indirect1` | uint16 LE **单级间接块指针**。当文件 > 48 KB 时，该块存放连续的 uint16 LE 数据块号列表（单块最多索引 8,192 个块）。 |
| `26..29` | 4 B | `indirect2..3` | 保留 / 扩展间接指针（通常 `0xFFFF`）。 |
| `30..31` | 2 B | `sector_tag` | 仅槽位 0 写入 `0xA8 0xA8` 作为扇区有效标记；槽位 1..N 保持 `0xFF 0xFF`。 |

### 5.3 16 字节目录项结构与目录排序写回

目录文件的内容由若干个 16 KB 数据块组成，内部按 **16 字节** 为一个目录项顺序排列：

| 偏移 | 长度 | 字段名 | 说明 |
| ----- | ----- | ----- | ----- |
| `0..1` | 2 B | `inode_id` | uint16 LE，指向对应文件或子目录的 Inode 编号。`0x0000` 或 `0xFFFF` 表示已删除或空闲目录项。 |
| `2..15` | 14 B | `name` | GBK 编码的文件名（最多 14 字节），不足部分以 `0x00` 终止并补 `0xFF`。 |

* **Slot 0 约定**：每个目录第 0 个数据块的 **Slot 0（偏移 `0x00..0x0F`）** 固定存放父目录索引 `[parent_inode_id, ".."]`（根目录的 `parent_inode_id` 为 `0x0000`）。
* **目录排序写回规则**：重写目录顺序（如按文件名 A→Z 排序或手动调整顺序）时，必须**原样保留 Block 0 的 Slot 0**，收集所有有效 16 字节目录项并按目标顺序重新紧凑写入目录的数据块（剩余空槽填 `0xFF`），再按第 3 节规范重算全部 32 页 ECC/XOR 与 Page 31 16-bit 块校验和。

---

## 6. 系统区与用户区寻址规则（LBN vs 物理块）

给定 Inode 或间接块中的芯片块号 `chip_blk`：

1. **系统区（`chip_blk < user_start`）**：
   * 扫描整个 `.nand` 所有物理块的第 0 页 OOB：若 `OOB[9] == 0xAA` 且 `LBN = OOB[0] | (OOB[1] << 8)` 不等于 `0xFFFF`，建立映射 `lbn_map[LBN] = phys_blk`。
   * 读取时通过 `phys_blk = lbn_map[chip_blk]` 定位物理块（兼容系统区磨损均衡与坏块重映射）。
2. **用户区（`chip_blk >= user_start`）**：
   * 用户区物理块 OOB 的 `0..1` 通常为 `0xFFFF`，直接线性映射到主 `.nand` 文件中的物理块：`phys_blk = chip_blk - 2`。

---

## 7. 6502 Bank 5 固件关键例程索引（`nc2000.nor`）

在 `nc2000.nor` 的 Bank 5（文件偏移 `0x028000 ~ 0x02FFFF`）中实现了完整的文件系统驱动：

| CPU 地址 | Bank 5 内偏移 | `.nor` 绝对偏移 | 关键指令特征 / 功能定位 |
| ----- | ----- | ----- | ----- |
| `$992F` | `0x192F` | `0x02992F` | `LDA #$A8` — Inode 扇区 `0xA8A8` 标记扫描与写入入口 |
| `$9A59` | `0x1A59` | `0x029A59` | `AND #$C0 / CMP #$C0` — Inode 状态位（`0xC0` 活跃态）校验 |
| `$9AB7` | `0x1AB7` | `0x029AB7` | `LDA #$A8` — Inode 扇区初始化/回收（GC）相关逻辑 |
| `$9CEC` | `0x1CEC` | `0x029CEC` | 引用 `0x0220` — 读取 Superblock `+0x0220` 扇区页表 |
| `$B29F` | `0x329F` | `0x02B29F` | `"ggv "` 字符串常量 — Superblock 签名校验例程 |
| `$BCFE` | `0x3CFE` | `0x02BCFE` | `"ggv "` 字符串常量 — 格式化/重建 Superblock 例程 |

---

## 8. 安全写入文件（CRUD）与常见踩坑清单

向真实 `.nand` + `.nor` 执行 **新增、覆盖/编辑、重命名、目录排序写回、删除（含递归删除）** 时，需严格遵守 NOR Flash 的 **Copy-on-Write（写时复制）** 规则：

1. **分配 NAND 块**：在 NOR 位图扇区中寻找 `bit == 1` 且 `chip_blk >= user_start` 的空闲块，将对应 bit 清为 `0`。
2. **写入 NAND 数据与 OOB**：按第 3 节规范写入 32 页数据 + ECC + `0xAA` + XOR + Page 31 16-bit 块校验和。若文件 > 48 KB，需额外分配 1 块作为单级间接块。
3. **更新或新增 Inode**：
   * 修改已有 Inode（如原地编辑文件内容或目录扩容）时，先将旧 Inode 的 `state` 字节从 `0xC0` 改为 `0x40`，再在活跃 `0xA8A8` 扇区中找全 `0xFF` 的 32 B 空槽位写入新记录。
   * 删除文件/目录时，先清除父目录中的 16 B 目录项（`inode_id = 0x0000`），释放用户区数据块并擦除为 `0xFF`，最后将 Inode `state` 置为 `0x00`。
4. **重命名**：直接修改父目录块中对应 16 B 目录项的 `bytes[2..15]`（校验 GBK 长度 ≤ 14 字节且同目录无重名）并重算该块 ECC/XOR/校验和。

### 常见导致“真实 ROM 解析错乱”的五大根因

| 编号 | 错误实现 | 导致后果 | 正确做法 |
| ----- | ----- | ----- | ----- |
| 1 | 仅在每个 NOR Bank `+0x0000` 查找 `"ggv "` | 漏掉 `fc42` (`+0x2000`)、`nc2600` (`+0x1800`)、`nc3000` (`+0x6000`) | 归一化 NOR 后按 `0x0800` 步长全盘扫描 `"ggv "` |
| 2 | 硬编码扫描 Bank 14/15 固定偏移 | `fc42`/`nc2600` 的 Bank 15 是程序数据，误解析乱码 Inode | 仅解析带 `0xA8A8` 标记的活跃 Inode 扇区 |
| 3 | 按 2 KB 固定步长筛选 `0xA8A8` | 1 MB NOR 机型（`nc3000`/`tc1000`）采用 4 KB 扇区，漏掉后半扇区 | 根据 NOR 大小动态采用 `0x0800` 或 `0x1000` 扇区步长 |
| 4 | 未区分系统区 LBN 与用户区物理块 | 系统区错位或用户区找不到块，读取全乱 | `< user_start` 查 `lbn_map`，`>= user_start` 用 `chip_blk - 2` |
| 5 | 写入 NAND 时未重算 Page 31 16-bit 块校验和 | 模拟器/真机开机触发块校验失败 | 每次写块重算每页 ECC/XOR 及 Page 31 `OOB[14..15]` |

---

## 9. 最小可运行参考解析器（Python）

以下脚本已在 `nc2000`、`fc42`、`nc2600`、`nc3000`、`tc1000` 五款真实 ROM 上全部实测通过：

```python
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
