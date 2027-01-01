/**
 * 在普通 Node 下跑官方 WorkspaceRegistry 隔离验收（供 CI job 与 release.ps1 发版门禁共用）。
 * 做法：在系统临时目录用 npm 安装钉死版本的官方包（不污染仓库 package.json / lockfile），
 * 以 DSCC_VERIFY_NODE_MODULES 指定包路径执行 verify-official-isolated.mjs，结束后清理临时目录。
 * 全程使用临时 DSH_HOME，绝不读取或修改用户真实会话。
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// 与插件 engines.dsh (>=0.4.0-0 <0.5.0-0) 对齐的已发布官方包版本；升级时与 cordis 配套一起改。
const OFFICIAL_DEPS = [
  "@deepseek-ai/cordis@4.3.1-alpha.1",
  "@deepseek-ai/dsh-storage@0.4.1-alpha.1",
  "@deepseek-ai/dsh-storage-json@0.4.1-alpha.1",
  "@deepseek-ai/dsh-storage-domain@0.4.1-alpha.1",
  "@deepseek-ai/dsh-workspace@0.4.1-alpha.1",
  "@deepseek-ai/schemastery@3.21.0",
];

/** 不经过 shell 定位 npm-cli.js（Windows / macOS / Linux 通用，避开 cmd 引号转义问题）。 */
function resolveNpmCli() {
  const candidates = [
    resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    resolve(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  const which = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["npm"], { encoding: "utf8" });
  for (const line of String(which.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const dir = line.toLowerCase().endsWith(".cmd") ? dirname(line) : dirname(line);
    for (const rel of ["node_modules/npm/bin/npm-cli.js", "../lib/node_modules/npm/bin/npm-cli.js"]) {
      const p = resolve(dir, rel);
      if (existsSync(p)) return p;
    }
  }
  throw new Error("cannot locate npm-cli.js");
}

const root = fileURLToPath(new URL("..", import.meta.url));
const tempDir = await mkdtemp(join(tmpdir(), "dscc-official-deps-"));
const nodeModules = join(tempDir, "node_modules");

try {
  await mkdir(tempDir, { recursive: true });
  console.log("[official-verify] 在临时目录安装官方包：" + tempDir);
  const npmCli = resolveNpmCli();
  const args = [npmCli, "install", "--prefix", tempDir, "--no-audit", "--no-fund", "--no-save", "--save-exact", ...OFFICIAL_DEPS];
  const install = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (install.status !== 0) {
    console.error("[official-verify] 安装官方包失败，退出码 " + install.status);
    process.exitCode = install.status || 1;
  } else {
    const verify = spawnSync(process.execPath, [join(root, "scripts", "verify-official-isolated.mjs")], {
      stdio: "inherit",
      env: { ...process.env, DSCC_VERIFY_NODE_MODULES: nodeModules },
    });
    process.exitCode = verify.status || 0;
    if (verify.status !== 0) console.error("[official-verify] 隔离验收失败，退出码 " + verify.status);
  }
} finally {
  await rm(tempDir, { recursive: true, force: true });
  console.log("[official-verify] 临时目录已清理");
}