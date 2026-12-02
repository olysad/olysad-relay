/**
 * 测试用的模块解析钩子（Node ESM loader hooks）。
 *
 * 为什么需要它：src/lib 里的模块相互导入时写的是无扩展名的相对路径
 * （例如 pricing.ts 里的 `import { adminClient } from "./supabase"`），
 * 这是 Next / TypeScript（moduleResolution: "bundler"）允许的写法，
 * 但 Node 原生 ESM 解析器要求相对路径必须带扩展名，
 * 直接跑会报 ERR_MODULE_NOT_FOUND: Cannot find module '.../src/lib/supabase'。
 *
 * 业务代码不能为了测试去改成带扩展名（那是把测试的成本转嫁到生产代码上），
 * 所以这里补一个**只做扩展名补全**的 resolve 钩子：
 *   - 只处理相对 / 绝对路径的 specifier，裸包名（@supabase/... 等）一律交给默认解析；
 *   - 目标文件真实存在时不做任何干预；
 *   - 不存在时依次尝试 .ts / .tsx / .js / .mjs / .cjs / .json，再试 index.*；
 *   - 全都不存在就交回默认解析，让 Node 报它本来那个错。
 *
 * 类型本身由 Node 内置的 type stripping 处理（--experimental-strip-types），
 * 这个文件不做任何转译，也不引入 tsx / ts-node / jest 之类的依赖。
 */
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 补全时按顺序尝试的扩展名（本项目里实际只会命中 .ts） */
const CANDIDATE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"];

function isPathSpecifier(specifier) {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/")
  );
}

export async function resolve(specifier, context, nextResolve) {
  if (!isPathSpecifier(specifier) || !context.parentURL) {
    // 裸包名：Node 原生 ESM 只认 package.json 的 exports 映射。`next` 15 的包没有
    // exports 字段，`next/headers` 这类子路径要靠 Next 自己的构建器补 `.js`；
    // 测试环境没有那层，所以默认解析失败时退一步试 `xxx.js`（只对裸包名做）。
    try {
      return await nextResolve(specifier, context);
    } catch (err) {
      if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
        try {
          return await nextResolve(specifier + ".js", context);
        } catch {
          /* 还是不行就抛原始错误 */
        }
      }
      throw err;
    }
  }

  const target = new URL(specifier, context.parentURL);
  if (target.protocol !== "file:") return nextResolve(specifier, context);

  const path = fileURLToPath(target);
  // 已经是一个真实存在的文件：不干预，交给 Node 自己判断格式
  if (existsSync(path) && statSync(path).isFile()) {
    return nextResolve(specifier, context);
  }

  for (const ext of CANDIDATE_EXTENSIONS) {
    const candidate = path + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
  }
  for (const ext of CANDIDATE_EXTENSIONS) {
    const candidate = `${path}/index${ext}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
  }

  return nextResolve(specifier, context);
}
