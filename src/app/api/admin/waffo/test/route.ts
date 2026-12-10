import { NextRequest } from "next/server";
import { requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { getWaffoEnvironment, parseWaffoEnvironment, checkWaffoCredentials } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * Waffo「测试连接」（仅管理员）。
 *
 *   POST ?env=test|prod&remote=0|1  → { ok, env, remote, missing, steps: [{ name, level, detail }] }
 *
 *   - ok：整体能不能用（缺项为空 && 私钥能解析 && 能签名 && 远程层通过）
 *   - remote：远程只读层是否通过（false 时「Waffo 认不认这把钥匙」未验证）
 *   - env：实际检测的环境（`test` / `prod`；`?env` 非法时按 test，绝不落到 prod）
 *   - missing：缺哪几个键名（空数组 = 齐全）
 *   - steps：逐项结果。`level` 是 `"ok" | "warn" | "fail"`——
 *     warn 只表示「看着不像但有可能是对的」（例如 ID 前缀），**不影响 ok**
 *
 * 后台「收费管理 → Waffo 收款」的「测试连接」按钮调它，让管理员在配完凭据后
 * 能当场确认「这套凭据在本地能不能用」，不用等用户下单失败才发现。
 *
 * ## 探测什么、不探测什么（重要，别在这里加东西）
 *
 * **做两件事，都不产生订单、不花钱、不写库：**
 *
 *   1. **本地层**：四个 ID 类凭据齐不齐 → ID 形状 → 私钥能不能解析成 RSA PKCS#8 →
 *      能不能用这把私钥成功算一次 RSA-SHA256 签名。私钥解析与签名用的是
 *      `lib/waffoApi.ts` 里**和下单完全相同的**那几个函数，所以「这里通过、下单签名却失败」
 *      不会发生。
 *   2. **远程只读层**：用同一把私钥签名，打 Waffo 的 GraphQL 读接口
 *      `POST /v1/graphql`，发一条纯查询 `query { stores { id name status } }`。
 *      官方架构里 REST `/v1/actions/*` 是写、GraphQL `/v1/graphql` 是读，
 *      所以这条**不建会话、不建订单、不改任何数据**，却能让 Waffo 真正回答
 *      「认不认这把钥匙」（签名不对就是 401）。
 *
 * **为什么不用 `create-session` 当探针**：那是写接口，调一次就往商户后台扔一张订单，
 * prod 环境还可能被真的付掉。在「检查一下配置」这个场景里那是不可接受的副作用。
 *
 * 远程层通了只代表「钥匙被 Waffo 认了」，**不等于一定能收款**——商品配置、环境、
 * 风控都还可能在更后面拦。界面上必须把这个边界讲明白。
 *
 * 远程探针是**可选的**：`?remote=0` 可以只跑本地层（例如 Waffo 在维护、
 * 或者只是想快速确认私钥格式）。默认跑，因为它才是「测试连接」真正的价值所在。
 *
 * ## 三条必须守住的约定
 *
 * 1. **一律回 200**：这是「检测」不是「业务」。凭据错 / 未配置 / 私钥坏了都是
 *    正常的检测结果，用 `{ ok:false }` + `steps` 表达；回 4xx/5xx 会让后台
 *    只剩一句「网络错误」，把「该去补哪个字段」这个最有用的信息弄丢。
 *    只有「没登录 / 不是管理员」（`requireApiAdmin` 给的）和「没配 Supabase」例外，
 *    那两个不是检测结果。
 * 2. **绝不回显凭据**：`steps[].detail` 里只描述「能不能解析」，不描述「它长什么样」。
 *    `checkWaffoCredentials` 的返回值本来就没有密钥内容（见 lib/settings.ts 的注释），
 *    这个路由**不要再往里加任何字段**。
 * 3. **三种失败要分得开**：凭据缺失（去补字段）/ 私钥解析失败（重新粘私钥）/
 *    签名失败（私钥类型不对）修法完全不同，`steps` 里一项一条、各自带 `detail`，
 *    不要糊成一句「失败」。
 *
 * ## env 参数
 *
 * `?env=test|prod` 指定要检测哪个环境；**不传就用当前生效的 `waffo_environment`**
 * （后台默认就该测「你现在正在用的那套」）。传了非法值 → 按 `test` 处理并
 * 在返回里如实回 `env: "test"`——**不会**因为参数写错就落到 prod。
 * 允许显式指定，是因为切到 prod 之前应该能先单独验一次 prod 那套，不然就只能
 * 「切过去 → 立刻暴露在真钱上 → 再测」，顺序反了。
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  // 判别联合：只能写 `if (error) return error`，写成 `if (!user)` 会漏掉 403
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  /*
   * env 的判定：先看 URL 参数，没有再读当前生效值。
   * 两者都过 `parseWaffoEnvironment`，非法值统一落 `test`——这是全局唯一的
   * fail-closed 口径，路由里不另写一套（另写一套迟早和读取侧分叉）。
   */
  const rawEnv = req.nextUrl?.searchParams?.get("env") ?? null;
  let env = rawEnv != null && rawEnv.trim() !== "" ? parseWaffoEnvironment(rawEnv) : null;
  if (env === null) {
    try {
      env = await getWaffoEnvironment();
    } catch {
      // 读库失败也只是「测不了」，别把后台搞成 500；落到 test（fail-closed）
      env = "test";
    }
  }

  /*
   * 远程序列只读探针默认开。`?remote=0` 关掉只跑本地层——
   * 给「Waffo 在维护、只想确认私钥格式」这种场景留个出口。
   */
  const remoteParam = req.nextUrl?.searchParams?.get("remote");
  const probeRemote = remoteParam !== "0" && remoteParam !== "false";

  try {
    const r = await checkWaffoCredentials(env, { probeRemote });
    return Response.json({
      ok: r.ok,
      env: r.env,
      // 远程只读层跑成没有（false = 「Waffo 认不认这把钥匙」这一步没验）
      remote: r.remote,
      // 缺哪几个键名（空数组 = 齐全）。界面据此提示「还差哪一格」
      missing: r.missing,
      // 逐项结果：{ name, level, detail }。level=fail 的 detail 就是「为什么」，可直接显示
      steps: r.steps,
    });
  } catch (e) {
    // checkWaffoCredentials 自己承诺不抛；这里兜的是「读库挂了」那种
    // 意料之外的情况。仍然回 200，把它当成一条检测结论而不是服务器故障。
    return Response.json({
      ok: false,
      env,
      missing: [],
      steps: [{ name: "读取配置", level: "fail", detail: (e as Error).message || "读取配置失败" }],
    });
  }
}
