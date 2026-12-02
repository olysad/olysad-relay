/**
 * 在 Node 启动时注册 resolve-ts.mjs 里的解析钩子。
 *
 * 用法见 package.json 的 "test"：
 *   node --import ./tests/register-ts.mjs --test tests/*.test.ts
 *
 * 单独拆一个文件是因为 module.register() 必须在主线程调用，
 * 而钩子实现跑在 loader 线程里，两者不能是同一个模块入口。
 */
import { register } from "node:module";

register("./resolve-ts.mjs", import.meta.url);
