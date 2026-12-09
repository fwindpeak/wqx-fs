# 文曲星文件系统与字库工作台（WQX FS & Font Studio）

纯前端离线工具项目，用于管理文曲星（NC2000 / FC42 / NC2600 / NC3000 / TC1000）真实 `.nor` + `.nand` 镜像中的文件系统、与外界互相导入导出文件、提取 `CCG.BIN` 全尺寸点阵字库与 570 个 16×16 专属图标，以及执行 NAND ↔ DAT 校验转换。

项目**不包含任何演示/模拟数据**，所有解析与写回均严格作用于您加载的真实 ROM 文件。

## 目录结构

| 路径 | 说明 |
| :--- | :--- |
| `index.html` | 主页面入口（可直接用浏览器双击打开，或通过任意静态文件服务器访问） |
| `styles.css` | 工作台样式表（纯原生 CSS，无外部 CDN 依赖） |
| `src/gbk-codec.js` | GBK 编解码器（基于 `TextDecoder('gbk')` 动态构建 Unicode→GBK 逆向表） |
| `src/wqx-nand.js` | NAND 物理块读写、24-bit ECC / XOR / 16-bit 块校验和、NAND↔DAT 互转引擎 |
| `src/wqx-fs.js` | 跨机型文件系统读写引擎（支持 2 KB / 4 KB NOR 扇区、LBN/物理块两段式寻址、CoW 写回与单级间接块） |
| `src/wqx-ccg.js` | `CCG.BIN` 字库解析、点阵渲染与 GBK 线性字库 / C 头文件 / PNG 图集导出 |
| `src/app.js` | 前端界面交互控制器 |
| `docs/WQX_Filesystem_and_Font_Spec.md` | 完整逆向技术规格文档（含五款机型实测表、6502 Bank 5 入口索引与 Python 参考代码） |
| `tests/verify_roms.mjs` | Node.js 自动化端到端验证脚本（校验真实 ROM 读写、间接块与 ECC/XOR/校验和） |

## 快速启动

1. **直接打开**：双击 `index.html` 即可在 Chrome / Edge / Firefox / Safari 中离线运行（无需构建或安装依赖）。
2. **本地静态服务（可选）**：
   ```bash
   python3 -m http.server 8080
   # 访问 http://localhost:8080
   ```
3. **运行自动化 ROM 验证测试（需 Node.js 18+）**：
   ```bash
   node tests/verify_roms.mjs /path/to/NC2000-wasm/web/public/roms
   ```
