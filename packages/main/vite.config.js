import { getNodeMajorVersion } from "@app/electron-versions";
import { spawn } from "child_process";
import electronPath from "electron";
import { builtinModules } from "module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "url";
import rootPkg from "../../package.json" assert { type: "json" };
import pkg from "./package.json" assert { type: "json" }; // 引入 package.json

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default /**
 * @type {import('vite').UserConfig}
 * @see https://vitejs.dev
 */
({
  build: {
    ssr: true,
    sourcemap: "inline",
    outDir: "dist",
    assetsDir: ".",
    target: `node${getNodeMajorVersion()}`,

    // ❌ 原 build.lib 已删：lib 模式会无视 rollupOptions.input，
    //    导致 swipl.worker 入口不被构建。
    //    多入口走下面的 rollupOptions.input。
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, "src/index.ts"),
        "swipl.worker": path.resolve(
          __dirname,
          "src/libs/prolog/worker/entry.ts",
        ),
      },

      // 1️⃣ 动态且绝对安全的 External 配置
      external: [
        "electron",
        // 自动将 package.json 中所有的第三方依赖（如 @orpc/server 等）排除
        ...Object.keys(pkg.dependencies || {}),
        ...builtinModules,
        ...builtinModules.map((m) => `node:${m}`),

        // 匹配子包或深层路径引用
        /^(better-sqlite3|@lancedb\/lancedb|node-llama-cpp)/,
        // 匹配现代符合 ESM 规范的 node: 前缀内置模块
        /^node:/,

        // swipl-wasm（含 dist/swipl/swipl-bundle.js）：不能 inline，
        // 否则那 ~50MB base64 bundle 会被 Cook 进 worker chunk。
        /^swipl-wasm(\/|$)/,

        // threadsx（含 threadsx/worker 子路径）：字符串 external 只精确
        // 匹配 id，subpath 需要 regex 才 external。
        /^threadsx(\/|$)/,
      ],

      output: {
        format: "es",
        entryFileNames: "[name].js",
      },
    },

    emptyOutDir: true,
    reportCompressedSize: false,
  },
  plugins: [rawTextPlugin(), handleHotReload()],
  define: {
    // 注入为全局常量，确保加上 JSON.stringify
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
});

// 自定义插件：将 .tpl 和 .txt 文件作为字符串导入
function rawTextPlugin() {
  return {
    name: "vite-plugin-raw-text",
    transform(_code, id) {
      if (id.endsWith(".tpl") || id.endsWith(".txt")) {
        const content = readFileSync(id, "utf-8");
        return {
          code: `export default ${JSON.stringify(content)}`,
          map: null,
        };
      }
    },
  };
}

/**
 * Implement Electron app reload when some file was changed
 * @return {import('vite').Plugin}
 */
function handleHotReload() {
  /** @type {ChildProcess} */
  let electronApp = null;

  /** @type {import('vite').ViteDevServer|null} */
  let rendererWatchServer = null;

  return {
    name: "@app/main-process-hot-reload",

    config(config, env) {
      if (env.mode !== "development") {
        return;
      }

      const rendererWatchServerProvider = config.plugins.find(
        (p) => p.name === "@app/renderer-watch-server-provider",
      );
      if (!rendererWatchServerProvider) {
        throw new Error("Renderer watch server provider not found");
      }

      rendererWatchServer =
        rendererWatchServerProvider.api.provideRendererWatchServer();

      process.env.VITE_DEV_SERVER_URL =
        rendererWatchServer.resolvedUrls.local[0];

      return {
        build: {
          watch: {},
        },
      };
    },

    writeBundle() {
      if (process.env.NODE_ENV !== "development") {
        return;
      }

      /** Kill electron if a process already exists */
      if (electronApp !== null) {
        electronApp.removeListener("exit", process.exit);
        electronApp.kill("SIGINT");
        electronApp = null;
      }

      /** Spawn a new electron process */
      electronApp = spawn(String(electronPath), ["--inspect", "."], {
        stdio: "inherit",
      });

      /** Stops the watch script when the application has been quit */
      electronApp.addListener("exit", process.exit);
    },
  };
}
