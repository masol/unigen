// packages/main/src/libs/mcp/prepare/qr.ts
//
// 从终端输出里抽取二维码字符矩阵，并渲染为 PNG data URL。
//
// ── 字符 → 像素映射 ─────────────────────────────────────────
//   终端二维码由"半块"字符组成，一个字符高度内承载上下两行像素：
//     '█' (U+2588) → 上黑 下黑
//     '▀' (U+2580) → 上黑 下白
//     '▄' (U+2584) → 上白 下黑
//     ' '          → 上白 下白
//   一格宽度即一个"模块"。
//   重编码为 PNG 时：遍历每个字符、拆成上下两个像素行，按黑白上色，
//   然后每模块放大 N 像素（默认 N=8），加 quiet zone（默认 4 模块）后
//   经 zlib 压缩输出灰度 PNG，转 base64 data URL。
//
// ── 本文件做两件事 ──────────────────────────────────────────
//   1. `extractQrMatrix`：从累计终端输出中抽取二维码字符矩阵；
//   2. `renderQrMatrixToPngDataUrl`：把矩阵渲染为 PNG data URL，
//      让 UI 侧直接用内联 <img> 展示（比等宽字体代码块可靠得多，
//      微信 / 手机相机的扫码器可以识别）。
//
// ── 历史修复（保留）────────────────────────────────────────
//   1. 阈值从 0.7 → 0.5，放宽块字符占比。真实二维码行“█▄▀ 空格”混合，
//      某些行里空格占比可能高（尤其首行/末行/带 quiet zone），旧的
//      0.7 会误把合法行判为非二维码行 → 连续段被截断 → 拼不出完整矩阵。
//   2. 行分割不再用 `\r?\n`，改用 `/[\r\n]+/`，容忍单独的 `\r`（某些
//      终端用 CR 覆盖当前行）。
//   3. 长度门限降到 4（matrix 里 4 就是缩短的最小单位），只要“块字符
//      占比达到 0.5”，即便行首行尾仍有 1~2 空格也无妨。
//   4. `looksLikeQrLine` 里沿用「至少 1 个非空块字符」的要求，避免
//      全空白行被误判。

import { deflateSync } from "node:zlib";

const BLOCK_CHARS = new Set(["█", "▀", "▄", " "]);
// 至少要有 1 个“非空块字符”（█/▀/▄），否则纯空格行不算二维码行。
const NON_EMPTY_BLOCKS = new Set(["█", "▀", "▄"]);

// 去掉 CSI / OSC 等常见 ANSI 序列，避免污染矩阵判定。
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(input: string): string {
    return input.replace(ANSI_RE, "").replace(OSC_RE, "");
}

/**
 * 判定某一行是否“像二维码行”：足够长 + 至少一个非空块字符。
 *
 * 注意：**不再要求 block ratio >= 0.7**。真实二维码的某一行（尤其边缘
 * 行）可能只有少量 `█/▀/▄`，而大量空格。0.7 的阈值会把它们误判为非
 * 二维码行，从而截断矩阵。这里放宽到 0.5——只要求“整体分布仍然像
 * 二维码”，不追求每行都塞满块字符。
 */
function looksLikeQrLine(line: string): boolean {
    if (line.length < 4) return false;
    let blocks = 0;
    let nonEmptyBlocks = 0;
    for (const ch of line) {
        if (BLOCK_CHARS.has(ch)) blocks++;
        if (NON_EMPTY_BLOCKS.has(ch)) nonEmptyBlocks++;
    }
    if (nonEmptyBlocks === 0) return false;
    return blocks / line.length >= 0.5;
}

/**
 * 从累计输出中抽取最长的一段连续二维码行，作为 matrix。
 * 找不到返回空数组。
 */
export function extractQrMatrix(plainText: string): string[] {
    // 用 /[\r\n]+/ 而非 /\r?\n/：容忍单独 \r（某些终端用 CR 覆写当前行）。
    const lines = stripAnsi(plainText).split(/[\r\n]+/);
    let best: string[] = [];
    let current: string[] = [];

    for (const raw of lines) {
        const line = raw.replace(/\s+$/, "");
        if (looksLikeQrLine(line)) {
            current.push(line);
        } else {
            if (current.length > best.length) best = current;
            current = [];
        }
    }
    if (current.length > best.length) best = current;

    // 至少 4 行才认为是二维码
    return best.length >= 4 ? best : [];
}

/** 判断输出里是否已经出现二维码。 */
export function hasQr(plainText: string): boolean {
    return extractQrMatrix(plainText).length > 0;
}

// ────────────────────────────────────────────────────────────
// Matrix → PNG data URL
// ────────────────────────────────────────────────────────────

/**
 * 每个终端半块字符承载的上下两行像素（true = 黑，false = 白）。
 *
 *   '█' (U+2588) → [上黑, 下黑]
 *   '▀' (U+2580) → [上黑, 下白]
 *   '▄' (U+2584) → [上白, 下黑]
 *   ' '          → [上白, 下白]
 *
 * 未知字符按"双白"处理（不破坏整体布局，也不会引入假的黑像素）。
 */
function charToPixels(ch: string): [boolean, boolean] {
    switch (ch) {
        case "█":
            return [true, true];
        case "▀":
            return [true, false];
        case "▄":
            return [false, true];
        case " ":
            return [false, false];
        default:
            return [false, false];
    }
}

interface PixelGrid {
    /** 1 = 黑，0 = 白；行主序，长度 = width * height。 */
    pixels: Uint8Array;
    width: number;
    height: number;
}

function matrixToPixelGrid(matrix: string[]): PixelGrid {
    const rows = matrix.length;
    // 容忍各行长度不一（真实终端输出偶有发生）——按最长行对齐，
    // 缺失字符按空格（= 双白）补齐。
    const cols = matrix.reduce((m, row) => Math.max(m, row.length), 0);
    const width = cols;
    const height = rows * 2;
    const pixels = new Uint8Array(width * height);

    for (let r = 0; r < rows; r++) {
        const line = matrix[r];
        const topRow = r * 2;
        const bottomRow = topRow + 1;
        for (let c = 0; c < cols; c++) {
            const [top, bottom] = charToPixels(line[c] ?? " ");
            if (top) pixels[topRow * width + c] = 1;
            if (bottom) pixels[bottomRow * width + c] = 1;
        }
    }

    return { pixels, width, height };
}

/**
 * 把像素网格按 `moduleSize` 放大、四周补 `quietZoneModules` 空白边。
 *
 * 说明：二维码扫描算法（尤其微信 / 手机相机）对"无静区"的图片不友好；
 * 4 模块 quiet zone 是 ISO/IEC 18004 推荐值。
 */
function scaleAndPad(
    grid: PixelGrid,
    moduleSize: number,
    quietZoneModules: number,
): PixelGrid {
    const totalModulesW = grid.width + quietZoneModules * 2;
    const totalModulesH = grid.height + quietZoneModules * 2;
    const width = totalModulesW * moduleSize;
    const height = totalModulesH * moduleSize;
    const pixels = new Uint8Array(width * height);

    for (let y = 0; y < grid.height; y++) {
        for (let x = 0; x < grid.width; x++) {
            if (!grid.pixels[y * grid.width + x]) continue;
            const baseY = (y + quietZoneModules) * moduleSize;
            const baseX = (x + quietZoneModules) * moduleSize;
            for (let dy = 0; dy < moduleSize; dy++) {
                const off = (baseY + dy) * width + baseX;
                pixels.fill(1, off, off + moduleSize);
            }
        }
    }

    return { pixels, width, height };
}

// ────────────────────────────────────────────────────────────
// 极简 PNG 编码器（8-bit 灰度，color type 0）
// ────────────────────────────────────────────────────────────
//
// 为什么不依赖第三方 PNG 库：
//   - 本场景只需"把二值像素数组编成 PNG"，用不到 alpha / RGB /
//     交错 / 压缩级别调优；
//   - `pngjs` / `sharp` 等库的依赖体积和原生编译成本，不适合塞进
//     Electron 主进程的冷路径；
//   - Node 内置 `zlib.deflateSync` 即可完成 IDAT；CRC32 + chunk
//     封装各 ~20 行代码，自备足矣。
//
// 未来若需要彩色 / 透明度 / 多图叠加，再考虑引入成熟库。

const PNG_SIGNATURE = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

let crcTableCache: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
    if (crcTableCache) return crcTableCache;
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    crcTableCache = table;
    return table;
}

function crc32(buf: Buffer): number {
    const table = getCrcTable();
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        // `buf[i]!` 是长度合法的访问（buf 是具体 Buffer），`table` 有 256 项。
        crc = table[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** PNG chunk 封装：length(4B BE) + type(4B) + data + crc(4B BE)。 */
function buildChunk(type: string, data: Buffer): Buffer {
    const lengthBuf = Buffer.alloc(4);
    lengthBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lengthBuf, typeBuf, data, crc]);
}

/**
 * 编码 8-bit 灰度 PNG（color type 0）。
 *
 * 位深 / 颜色类型：
 *   - bit depth = 8
 *   - color type = 0 (grayscale)
 *   - 每像素 1 字节，0 = 黑，255 = 白
 *
 * 扫描线：
 *   - 每行前缀 1 个 filter byte（0 = None，不做 per-row 滤波）；
 *   - 后接 width 个灰度字节。
 *
 * 二值图用 None 滤波 + zlib level 9 的压缩率已经足够好（几何重复性
 * 很高），不值得上 Sub / Up / Paeth 这些逐行滤波。（QR 的白/黑是
 * 大块区域，Deflate 自身的 LZ77+Huffman 就能压缩到极小。）
 */
function encodeGrayscalePng(grid: PixelGrid): Buffer {
    // IHDR: width(4) height(4) bitDepth(1) colorType(1)
    //       compression(1) filter(1) interlace(1)
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(grid.width, 0);
    ihdr.writeUInt32BE(grid.height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 0; // color type: 0 = grayscale
    ihdr[10] = 0; // compression: deflate (only)
    ihdr[11] = 0; // filter method: 0 (adaptive filtering per row)
    ihdr[12] = 0; // interlace: 0 (None)

    const stride = grid.width + 1; // +1 for filter byte
    const raw = Buffer.alloc(stride * grid.height);
    for (let y = 0; y < grid.height; y++) {
        raw[y * stride] = 0; // filter = None
        for (let x = 0; x < grid.width; x++) {
            raw[y * stride + 1 + x] = grid.pixels[y * grid.width + x]
                ? 0
                : 255;
        }
    }

    const idat = deflateSync(raw, { level: 9 });

    return Buffer.concat([
        PNG_SIGNATURE,
        buildChunk("IHDR", ihdr),
        buildChunk("IDAT", idat),
        buildChunk("IEND", Buffer.alloc(0)),
    ]);
}

export interface RenderQrOptions {
    /**
     * 每个二维码模块放大到多少个像素。
     *
     * - 太小（< 4）：扫描器可能识别不了；
     * - 太大（> 16）：data URL 变长，UI 侧渲染成本上升；
     * - 默认 8：微信 / 手机相机扫描通常可靠识别。
     */
    moduleSize?: number;
    /**
     * 每个方向 quiet zone（空白边框）宽度，单位：模块数。
     *
     * 扫码算法对无 quiet zone 的图片不友好；4 是 ISO/IEC 18004
     * 的推荐值。
     */
    quietZoneModules?: number;
}

/**
 * 把终端二维码矩阵渲染为 PNG data URL。
 *
 * 终端二维码用半块字符把上下两行像素合成一行显示（`█▀▄ ` 组合），
 * 本函数逆向拆回像素网格 → 放大 → 加 quiet zone → PNG 编码 →
 * base64 data URL。渲染端可以用 `<img src={...} />` 或 markdown
 * `![alt](data:image/png;base64,...)` 展示，扫码可靠性远超等宽字符
 * 代码块。
 *
 * 返回 `undefined` 的边界：
 *   - `matrix` 为空 → 无内容可渲染。
 *
 * 备注：
 *   - 若 `matrix` 内各行的长度不一致（真实终端输出偶有发生），
 *     按最长行对齐、缺失字符按空格（= 双白像素）补齐；
 *   - 输出的 PNG 是 8-bit 灰度图，压缩级别 9——对二值图压缩率
 *     很好；典型 33×33 模块二维码大约 2~3KB base64。
 */
export function renderQrMatrixToPngDataUrl(
    matrix: string[],
    options: RenderQrOptions = {},
): string | undefined {
    if (matrix.length === 0) return undefined;

    const moduleSize = Math.max(1, options.moduleSize ?? 8);
    const quietZoneModules = Math.max(0, options.quietZoneModules ?? 4);

    const grid = matrixToPixelGrid(matrix);
    if (grid.width === 0 || grid.height === 0) return undefined;

    const scaled = scaleAndPad(grid, moduleSize, quietZoneModules);
    const png = encodeGrayscalePng(scaled);
    return `data:image/png;base64,${png.toString("base64")}`;
}