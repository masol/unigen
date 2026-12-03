// packages/main/src/libs/coderuntime/engines/bash.reg.ts
//
// Bash / MSYS2 运行时注册表。
//
// Linux / macOS：使用系统 bash，无托管下载。
// Windows x86/x64：下载 MSYS2 便携归档（tar.xz），解压后使用 msys2_shell.cmd。
// Windows ARM：没有内置源，提示用户自行安装 MSYS2。
//
// 说明：
//   - MSYS2 的 `latest` 是滚动更新，无法提供稳定的 SHA256；因此这里不声明
//     `getExpectedSha256()`。若需要强校验，请在
//     `codeRuntime.engines.bash.archiveSha256` 中显式配置（会随 latest 变化）。
//   - 国内镜像按“下载速度 / 稳定性”排序；官方源作为兜底。

export interface Msys2Asset {
    /** 归档文件名。 */
    filename: string;
    /** 归档内入口脚本名。 */
    binaryName: string;
}

const MSYS2_ASSETS: Record<string, Msys2Asset> = {
    "win32-x64": {
        filename: "msys2-x86_64-latest.tar.xz",
        binaryName: "msys2_shell.cmd",
    },
    "win32-ia32": {
        filename: "msys2-i686-latest.tar.xz",
        binaryName: "msys2_shell.cmd",
    },
};

export function resolveMsys2Asset(
    platform: NodeJS.Platform,
    arch: NodeJS.Architecture,
): Msys2Asset | undefined {
    return MSYS2_ASSETS[`${platform}-${arch}`];
}

/**
 * 下载 base（末尾带 `/`）。
 *
 * 国内镜像来自用户提供列表；官方源作为最终兜底。
 */
export const MSYS2_DIST_BASE = {
    official: [
        "https://repo.msys2.org/distrib/",
        "https://mirror.msys2.org/distrib/",
    ],
    china: [
        "https://mirrors.ustc.edu.cn/msys2/distrib/",
        "https://mirrors.tuna.tsinghua.edu.cn/msys2/distrib/",
        "https://mirrors.aliyun.com/msys2/distrib/",
        "https://mirrors.cloud.tencent.com/msys2/distrib/",
        "https://mirrors.huaweicloud.com/msys2/distrib/",
    ],
} as const;

/**
 * MSYS2 的 pacman 镜像列表（国内）。
 *
 * `$arch` / `$repo` 是 pacman 变量，写入文件后由 pacman 解析，不要在此
 * 做任何替换。
 */
export const MSYS2_MIRRORLIST_MSYS = `# /etc/pacman.d/mirrorlist.msys
# 国内镜像优先（pacman 按顺序尝试，第一个成功即使用）

## 中国大陆镜像（推荐优先使用）
Server = https://mirrors.ustc.edu.cn/msys2/msys/$arch/
Server = https://mirrors.tuna.tsinghua.edu.cn/msys2/msys/$arch/
Server = https://mirrors.aliyun.com/msys2/msys/$arch/
Server = https://mirrors.cloud.tencent.com/msys2/msys/$arch/
Server = https://mirror.nju.edu.cn/msys2/msys/$arch/
Server = https://mirrors.bfsu.edu.cn/msys2/msys/$arch/
Server = https://mirrors.qlu.edu.cn/msys2/msys/$arch/
Server = https://mirror.iscas.ac.cn/msys2/msys/$arch/

## 官方源（备用，连接失败时兜底）
# Server = https://mirror.msys2.org/msys/$arch/
# Server = https://repo.msys2.org/msys/$arch/
`;

export const MSYS2_MIRRORLIST_MINGW = `# /etc/pacman.d/mirrorlist.mingw
# 国内镜像优先（pacman 按顺序尝试，第一个成功即使用）

## 中国大陆镜像（推荐优先使用）
Server = https://mirrors.ustc.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.tuna.tsinghua.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.aliyun.com/msys2/mingw/$repo/
Server = https://mirrors.cloud.tencent.com/msys2/mingw/$repo/
Server = https://mirror.nju.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.bfsu.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.qlu.edu.cn/msys2/mingw/$repo/
Server = https://mirror.iscas.ac.cn/msys2/mingw/$repo/

## 官方源（备用，连接失败时兜底）
# Server = https://mirror.msys2.org/mingw/$repo/
# Server = https://repo.msys2.org/mingw/$repo/
`;