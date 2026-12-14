# WQX Studio — 文曲星镜像文件系统工作台

纯前端、零依赖、完全离线运行的文曲星固件文件编辑器，支持 **NC2000 / FC42 / NC2600 / NC3000 / TC1000** 真实 `.nor` + `.nand` 镜像的直接读写与模拟器格式兼容。

## 核心功能

1. **一体化固件导入与多格式导出**
   * 支持一次性多选或拖入 `.nor` + `.nand`（及可选 `.nand0`），或直接导入 `.zip` / `.lavadevice` 固件包与 `.gz` 压缩镜像。
   * 兼容 `NC2000-wasm` 模拟器固件格式：自动识别并双向转换 `PHYSICAL_ORDER`（物理线性顺序）、`WQX2KUTIL`（32KB Bank 半页交换）、`TC1000_LEE` 格式，以及 `raw` / `wqxfixer (+2B)` / `full_chip`（含 `nand0` 整片）NAND 镜像。
   * 支持一次打包导出 `.zip` / `.lavadevice`，或一键批量下载修改后的 `.nor` + `.nand` 文件。
2. **完整文件管理（CRUD + 目录排序写回 + 批量导出）**
   * 支持导入多个文件（含拖放导入）、新建文本文件、新建文件夹、原地 GBK 文本编辑保存、二进制替换、重命名、单文件/递归目录删除。
   * 支持按 **磁盘原始顺序** 或 **文件名（A→Z / Z→A，可选目录优先）** 查看，支持在原始顺序下手动上移/下移，并可将当前排序直接写回目录 NAND 块（保留 Slot 0 并重算完整 ECC/XOR/16-bit 块校验和）。
   * 支持多选批量逐个导出文件、批量打包为 `.zip` 导出或批量删除。
3. **辅助工具**
   * **字库工具（CCG.BIN）**：轻量预览 16×16 / 12×12 点阵与 570 个专属图标，支持导出标准 GBK 字库、C 头文件与 PNG 图集。
   * **NAND ↔ DAT 校验**：剥离/重建 24-bit ECC、XOR 与 Page 31 16-bit 块校验和。

## 本地运行与测试

```bash
# 安装依赖（仅开发服务器 Vite）
bun install

# 启动热加载开发服务器 (HMR)
bun dev

# 构建静态产物到 dist/
bun run build

# 使用真实 ROM 运行端到端读写与模拟器格式校验测试
bun run verify /path/to/roms
```

## GitHub Pages 自动部署

仓库已内置 [deploy-pages.yml](.github/workflows/deploy-pages.yml) 工作流：推送到 `main` 分支后自动使用 Bun + Vite 构建 `dist/` 并发布到 GitHub Pages。首次启用时需在 GitHub 仓库完成两步配置：

1. **Settings → Branches**：将默认分支切换为 `main`。
2. **Settings → Pages → Build and deployment → Source**：选择 **GitHub Actions**。

## 技术文档

* 文件系统与模拟器固件规范：[docs/WQX_Filesystem_Spec.md](docs/WQX_Filesystem_Spec.md)
* `CCG.BIN` 点阵字库与 570 图标规范：[docs/WQX_Font_CCG_Spec.md](docs/WQX_Font_CCG_Spec.md)
