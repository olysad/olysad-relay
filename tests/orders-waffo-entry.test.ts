/**
 * `/orders` 页面的 **Waffo 充值入口**：渠道开关怎么影响页面、点「去付款」之后发生什么。
 *
 * ## 这个文件为什么存在
 *
 * 用户原话是「我该怎么下单啊 根本就没有入口下单啊」——Waffo 的接口全通了，但
 * `/orders` 只有爱发电一个按钮，真人走不到那条路。这类缺失**编译器看不见、
 * 现有测试也看不见**：页面照样能渲染，只是少了一个入口。
 *
 * 更要紧的是，这页决定「用户的钱付给谁」。2026-12-10 用户明确否掉了
 * 「两个按钮并排让用户自己选」（`both`）的方案，原话是「这会造成大乱子」。
 * 所以这里钉住的是三件事，一条都不能松：
 *
 *  1. **永远只有一个按钮、文案固定「去付款」**——界面上不出现渠道分流；
 *  2. **走哪条在服务端判**（`channelOf`），而且**只认 `waffo`，其余一律 `afdian`**
 *     （库里残留旧值 / 将来新增取值 / 读坏了，都退回用户本来就能用的那条）；
 *  3. **判定结果要真的进到页面脚本里**，否则按钮文案对了、点下去还是走错接口。
 *
 * ## 断言的是「结果」，不是「账面」
 *
 * 不是断言「文件里有 waffo 这个词」，而是：
 *  - 把 `channelOf` 从源码抠出来**真的求值**，逐值比对返回值（含非法旧值）；
 *  - 把内联脚本里的 `CHANNEL` 常量**抠出来真的求值**，确认它等于页面拿到的那条；
 *  - 把两个建单函数里「调哪个接口」那一行真的取出来比对。
 *
 * 页面是 async 服务端组件，顶层 import 了 `next/navigation` 和 `react`，纯 Node 里跑不起来
 * （和 `site-footer.test.ts` 的 `PageFooter` 同一个限制），所以走「取源码里那段纯逻辑求值」
 * 的路子，照 `tests/site-footer.test.ts` 的做法。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const PAGE = "src/app/orders/page.tsx";
const page = readFileSync(join(root, PAGE), "utf-8");

/* ================================================================== */
/* 0. 工具：从源码里抠出要测的那几段                                   */
/* ================================================================== */

/** 取 `pageScript(channel)` 返回的那个模板字符串（保留 ${...}，由调用方替换） */
function scriptTemplate(src: string): string {
  const start = src.indexOf("return `\n${TOAST_HELPER_JS}");
  assert.ok(start >= 0, "orders/page.tsx 里找不到 pageScript 的模板字符串（改名了？测试要同步改）");
  const open = src.indexOf("`", start);
  const close = src.indexOf("`;\n}", open + 1);
  assert.ok(close > open, "pageScript 的模板字符串没有闭合（被反引号截断了？）");
  return src.slice(open + 1, close);
}

/** 把模板字符串按真实渲染结果求值：只替换我们要断言的那几个插值，其余原样保留 */
function renderScript(channel: "afdian" | "waffo"): string {
  return scriptTemplate(page)
    .replace(/\$\{TOAST_HELPER_JS\}/g, "/* toast helper */")
    .replace(/\$\{PAGE_SIZE\}/g, "20")
    .replace(/\$\{AMOUNT_MIN\}/g, "1")
    .replace(/\$\{AMOUNT_MAX\}/g, "1000000")
    .replace(/\$\{CNY_LIMIT\}/g, "30000")
    .replace(/\$\{COOLDOWN_MS\}/g, "30000")
    .replace(/\$\{PAY_BTN_LABEL\}/g, "去付款")
    .replace(/\$\{channel\}/g, channel);
}

/** 从源码里抠出 `channelOf` 的函数体，用 new Function 真的求值 */
function loadChannelOf(): (mode: string) => string {
  const m = page.match(/function channelOf\(mode: WaffoChannelMode\): "afdian" \| "waffo" \{\n([\s\S]*?)\n\}/);
  assert.ok(m, "orders/page.tsx 里找不到 channelOf（改名了？测试要同步改）");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(`return function channelOf(mode) {${m[1]}\n};`)() as (mode: string) => string;
}

/** 在脚本文本里抠出某个函数体的源码（async 与否都认；到列首的 `}` 为止） */
function jsFunctionBody(name: string): string {
  const src = renderScript("afdian");
  let start = src.indexOf(`async function ${name}(`);
  if (start < 0) start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `脚本里找不到 ${name}`);
  // 函数体的结束是**列首**的那个 `}`（内层缩进的 `}` 不能当终点）
  const end = src.indexOf("\n}\n", start);
  assert.ok(end > start, `${name} 没有正常闭合`);
  return src.slice(start, end);
}

/* ================================================================== */
/* 1. 服务端：渠道开关 → 这一单走哪条（fail-closed 是重点）             */
/* ================================================================== */

describe("channelOf：开关 → 这一单走哪条，只认 waffo", () => {
  const channelOf = loadChannelOf();

  it("waffo 走 Waffo，afdian 走爱发电（两个合法值各走各的）", () => {
    assert.equal(channelOf("waffo"), "waffo");
    assert.equal(channelOf("afdian"), "afdian");
  });

  it("库里残留的旧值 both 按 afdian 处理（用户已明确否掉 both 方案）", () => {
    /*
     * 后端已经把 `both` 从类型和白名单里删了，但**老库里可能还留着这个字符串**。
     * 如果页面这边「认出了 both 就随便走一条」，就等于把已经否掉的分流又放回来。
     * 这里用 as any 模拟「类型上不合法、运行时真会出现」的那份旧数据。
     */
    assert.equal(channelOf("both" as never), "afdian");
  });

  it("任何非法 / 空 / 大小写变体都落到 afdian（fail-closed）", () => {
    /*
     * 方向必须是「少开一条线」：落到 afdian 只是退回加 Waffo 之前的样子，
     * 落到 waffo 才是把用户带到一条可能没配好凭据的路上。
     */
    for (const bad of ["", "  ", "WAFFO", "Waffo", "prod", "test", "off", "true", "1", "waffo "]) {
      assert.equal(channelOf(bad), "afdian", `开关值 ${JSON.stringify(bad)} 应该落到 afdian`);
    }
  });

  it("undefined / null（读设置失败）也落到 afdian，不抛", () => {
    assert.equal(channelOf(undefined as never), "afdian");
    assert.equal(channelOf(null as never), "afdian");
  });
});

describe("orders 页：开关只在服务端读一次，结果内联进脚本", () => {
  it("服务端调 getWaffoChannelMode()（不自己读库、不另写解析器）", () => {
    assert.match(page, /import \{[^}]*getWaffoChannelMode[^}]*\} from "@\/lib\/settings"/);
    assert.match(page, /const channel = channelOf\(await getWaffoChannelMode\(\)\)/);
    // 不另写一份解析器：白名单 / 默认值都以 settings.ts 为准
    assert.doesNotMatch(page, /parseWaffoChannelMode/, "页面不许自己解析开关值");
  });

  it("脚本里的 CHANNEL 常量就是服务端判出来的那条（两个取值各验一次）", () => {
    /*
     * 这一步是「结果断言」：真的把模板求值、再真的执行取出 CHANNEL。
     * 如果哪天有人把插值写死成 '${CHANNEL}'（拼错变量名）或者忘了传参，
     * 渲染出来会是字面量 `${...}`，这里立刻红。
     */
    for (const ch of ["afdian", "waffo"] as const) {
      const js = renderScript(ch);
      const m = js.match(/^const CHANNEL = '([^']*)';$/m);
      assert.ok(m, `脚本里找不到 CHANNEL 常量（channel=${ch}）`);
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const value = new Function(`return '${m[1]}';`)();
      assert.equal(value, ch, `channel=${ch} 时内联进脚本的 CHANNEL 应该是 ${ch}`);
      assert.doesNotMatch(m[1], /\$\{/, "CHANNEL 里残留了没被替换的插值");
    }
  });

  it("客户端不再请求一次开关（settings 只能在服务端读）", () => {
    const js = renderScript("waffo");
    assert.doesNotMatch(js, /getWaffoChannelMode|waffo_channel_mode/, "脚本里不许再读开关");
  });
});

/* ================================================================== */
/* 2. 页面：永远只有一个「去付款」按钮                                 */
/* ================================================================== */

describe("orders 页：界面上只有一个按钮、文案固定「去付款」", () => {
  it("按钮文案常量就是「去付款」，页面用它渲染", () => {
    assert.match(page, /const PAY_BTN_LABEL = "去付款";/);
    assert.match(page, /<button id="create" className="primary">\{PAY_BTN_LABEL\}<\/button>/);
  });

  it("没有第二个下单按钮（#create-waffo 之类一律不存在）", () => {
    /*
     * 2026-12-10 用户否掉「两个按钮并排让用户自己选」：钱付给谁变成用户的选择题，
     * 退款和客服都说不清。这条把那个方案钉死，防有人「顺手再加一个入口」。
     */
    assert.doesNotMatch(page, /id="create-waffo"/, "不许再出现第二个下单按钮");
    assert.doesNotMatch(page, /AFDIAN_BTN_LABEL|WAFFO_BTN_LABEL/, "按钮文案只许一份");
  });

  it("按钮文案不随开关变：两条路径的说明里都不出现「去爱发电支付」当按钮", () => {
    // 说明文字里可以解释「爱发电订单」这类事实，但不能把按钮叫成别的名字
    assert.doesNotMatch(page, /「去爱发电支付」/, "按钮统一叫「去付款」");
    assert.doesNotMatch(page, /「去 Waffo 付款」/, "按钮统一叫「去付款」");
  });

  it("界面上不出现上游服务商的名字（用户只需要知道收款渠道叫 Waffo）", () => {
    /*
     * 「Waffo」是我们自己的收款渠道名，可以出现在界面上；
     * 它背后的支付服务商名字只出现在代码注释和文档里，**不许进任何用户可见文案**。
     * 这里扫的是页面源码里所有拼进界面的字符串（模板字符串 + JSX 文本），
     * 一旦有人把商号写进 `textContent = ...` 或 JSX 里，这条就红。
     */
    const banned = /pancake|checkout\.com|waffo\.pancake/i;
    const jsxText = page.slice(page.indexOf("export default async function OrdersPage"));
    assert.doesNotMatch(jsxText, banned, "JSX 里出现了上游服务商名字");
    const js = renderScript("waffo");
    // 脚本里用户可见的文案：赋值给 textContent / innerHTML 的字符串，以及 toast 文案
    const visible = js.match(/(?:textContent|innerHTML)\s*=\s*[^;]+;/g) || [];
    assert.ok(visible.length > 0, "没扫到任何界面文案赋值，正则要跟着源码更新");
    for (const v of visible) {
      assert.doesNotMatch(v, banned, `界面文案里出现了上游服务商名字：${v.slice(0, 80)}`);
    }
  });

  it("沿用唯一的 DOMContentLoaded，不新开初始化入口", () => {
    const js = renderScript("waffo");
    const hits = js.match(/DOMContentLoaded/g) || [];
    assert.equal(hits.length, 2, "只许一处 addEventListener + 一处注释提及，多一处就是新入口");
  });
});

/* ================================================================== */
/* 3. 点击「去付款」之后：按 CHANNEL 分支到各自的接口                  */
/* ================================================================== */

describe("create()：按 CHANNEL 分支，两条路径分开写", () => {
  it("唯一入口先判 CHANNEL，waffo 才走 Waffo", async () => {
    const body = jsFunctionBody("create");
    assert.match(body, /if \(CHANNEL === 'waffo'\)/, "create() 必须按 CHANNEL 分支");
    assert.match(body, /createWaffo\(\)/, "waffo 分支要调 createWaffo");
    assert.match(body, /createAfdian\(\)/, "否则要调 createAfdian");
    /*
     * 真执行一遍分支：确认 waffo 只调 createWaffo、afdian 只调 createAfdian（不是两个都跑）。
     * 把 create 的函数体包进一个工厂，两个下游换成同形的 async 记录器
     * （返回 promise，让函数体里的 await 照常工作），跑完、等微任务队列清空再读记录。
     */
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    // 把 `async function create() { ... }` 包成 `return (async function () { ... })();`
    const inner = body.replace(/^async function create\(\) \{/, "");
    const makeRun = () => new Function(
      "CHANNEL", "createWaffo", "createAfdian",
      `return (async function () {${inner}})();`,
    );
    const runOnce = async (ch: "afdian" | "waffo"): Promise<string[]> => {
      const calls: string[] = [];
      const rec = (name: string) => () => { calls.push(name); return Promise.resolve(); };
      // 分支体里 await 了下游函数：等真实 async 函数跑完，调用记录才算完整
      await (makeRun()(ch, rec("waffo"), rec("afdian")) as Promise<void>);
      return calls;
    };
    assert.deepEqual(await runOnce("waffo"), ["waffo"], "开关是 waffo 时只能调 Waffo 建单");
    assert.deepEqual(await runOnce("afdian"), ["afdian"], "开关是 afdian 时只能调爱发电建单");
  });

  it("afdian 分支打的还是原来那个接口，一行没动", () => {
    const body = jsFunctionBody("createAfdian");
    assert.match(body, /api\('\/api\/pay\/afdian\/orders'/, "爱发电建单接口不许换");
    assert.match(body, /toastErr\(data\.error \|\| \('创建失败（HTTP ' \+ res\.status \+ '）'\)\)/);
    assert.match(body, /showPayModal\(data\.order, data\.pay_url\)/);
  });

  it("waffo 分支打 Waffo 建单接口，body 是 { usd_amount }", () => {
    const body = jsFunctionBody("createWaffo");
    assert.match(body, /api\('\/api\/pay\/waffo\/orders'/, "Waffo 建单接口不对");
    assert.match(body, /JSON\.stringify\(\{ usd_amount: usdAmount \}\)/);
    /*
     * 额度范围与爱发电那边同一份：两条路不能一个大一个小。
     * 断言的是**校验条件本身**（`< AMOUNT_MIN` 与 `> AMOUNT_MAX` 同时出现在同一个 if 里），
     * 不是「文件里出现过 AMOUNT_MAX」——后者在上游任何地方提一句就满足了，抓不住漏校验。
     */
    // 条件里嵌套了 Number.isFinite(...) 的括号，所以按行取 if 那一行 + 紧随的 toastErr 行
    const guard = body.match(/if \([^\n]*\) \{\n\s*toastErr\('额度要在/);
    assert.ok(guard, "Waffo 分支缺少额度校验（toastErr('额度要在…)）");
    assert.match(guard[0], /< AMOUNT_MIN/, "Waffo 分支必须校验下限");
    assert.match(guard[0], /> AMOUNT_MAX/, "Waffo 分支必须校验上限");
    assert.doesNotMatch(body, /api\('\/api\/pay\/afdian/, "Waffo 分支不许碰爱发电接口");
  });

  it("两条路径的按钮状态都会复原成「去付款」", () => {
    for (const fn of ["createAfdian", "createWaffo"]) {
      const body = jsFunctionBody(fn);
      assert.match(body, /btn\.textContent = PAY_BTN_LABEL/, `${fn} 的 finally 要把按钮文案复原`);
    }
  });
});

/* ================================================================== */
/* 4. 跳转时序：不在异步栈里自动开窗 / 自动跳走                        */
/* ================================================================== */

describe("Waffo 下单：跳转时序与爱发电那套一致，不自动跳", () => {
  it("脚本里没有 location.href 自动跳收银台（除了登录跳转那个既有函数）", () => {
    const body = jsFunctionBody("createWaffo");
    // 自动跳 = 用户还没看到订单号就离开了页面，出问题没法对单
    assert.doesNotMatch(body, /location\.href\s*=/, "不许在异步栈里自动跳走");
    assert.doesNotMatch(body, /window\.open/, "外部收银台不许走 window.open（Safari / 手机内核会拦）");
    assert.doesNotMatch(body, /location\.assign|location\.replace/, "不许用别的 API 绕开这条约束");
  });

  it("收银台地址交给模态里的 <a> 直链，靠用户点击这一次手势打开", () => {
    const page_ = page;
    // 直链节点存在、默认隐藏，由脚本按需设置 href
    assert.match(page_, /id="paymodal-link"/, "模态里要有收银台直链兜底");
    assert.match(page_, /rel="noopener noreferrer"/, "外部链接必须断开 opener");
    const show = jsFunctionBody("showWaffoModal");
    assert.match(show, /setPayModalLink\(payModalPayUrl, true\)/, "Waffo 模态要把地址挂到直链上");
  });

  it("Waffo 建单失败先关模态再提示（模态会盖住 toast）", () => {
    const body = jsFunctionBody("createWaffo");
    const hideAt = body.indexOf("hidePayModal();");
    const toastAt = body.indexOf("toastErr(waffoErrorText");
    assert.ok(hideAt >= 0 && toastAt > hideAt, "必须先 hidePayModal 再 toastErr");
  });

  it("错误提示按状态码可读，且不把「换渠道」甩给用户", () => {
    const js = renderScript("waffo");
    for (const code of ["400", "403", "429", "502", "500"]) {
      assert.match(js, new RegExp(`status === ${code}`), `缺 ${code} 的提示分支`);
    }
    assert.match(js, /status === 502\) return '收银台暂时打不开（订单已保存，可稍后重试）'/);
    /*
     * 页面只有一个按钮，用户不知道后台切了渠道，「建议你改用爱发电」这类话只会更乱。
     * 只看 waffoErrorText **函数体里真正返回的文案**（注释里解释这条规矩不算违规）。
     */
    const errFn = js.slice(js.indexOf("function waffoErrorText("));
    const errBody = errFn.slice(0, errFn.indexOf("\n}\n"));
    const returns = errBody.match(/return '[^']*'/g) || [];
    assert.ok(returns.length >= 5, "waffoErrorText 应该按状态码给多条文案");
    for (const r of returns) {
      assert.doesNotMatch(r, /爱发电/, `错误文案里不该让用户自己去换渠道：${r}`);
    }
  });
});

/* ================================================================== */
/* 4b. 弹窗里的「我已付款」：Waffo 没有可查的单，不许进 check()         */
/* ================================================================== */

describe("Waffo 弹窗的「我已付款」按钮", () => {
  it("CHANNEL 是 waffo 时直接给提示，不去查爱发电路由", () => {
    /*
     * Waffo 弹窗里 payModalOrderId 是 Waffo 订单表的 id，而 check() 查的是
     * /api/pay/afdian/orders/<id>——拿错 id 去查会查到别的订单或者直接 404，
     * 用户点一下就得到一条莫名其妙的报错。这条钉住「waffo 下不进 check()」。
     */
    const js = renderScript("waffo");
    const start = js.indexOf("$('paymodal-check').addEventListener");
    assert.ok(start >= 0, "找不到「我已付款」的绑定（改写了？测试要同步改）");
    const block = js.slice(start, js.indexOf("});", start) + 3);
    assert.match(block, /CHANNEL === 'waffo'/, "必须先判渠道");
    const guardAt = block.indexOf("CHANNEL === 'waffo'");
    const checkAt = block.indexOf("check(payModalOrderId");
    const returnAt = block.indexOf("return;", guardAt);
    assert.ok(checkAt > returnAt && returnAt > guardAt,
      "waffo 分支必须 return 在 check() 之前，否则会拿错 id 去查");
    assert.match(block.slice(guardAt, returnAt), /toast\(/, "waffo 分支要给用户一句说明");
  });
});

/* ================================================================== */
/* 5. 订单列表：两条渠道合并成一份                                     */
/* ================================================================== */

describe("订单列表：两条渠道合并，页面不许按渠道分开取", () => {
  it("没有给 Waffo 单独造列表接口", () => {
    assert.doesNotMatch(page, /api\/pay\/waffo\/orders\?page=/, "不要给 Waffo 造列表接口");
  });

  it("页面不直接拉爱发电那条列表接口（必须走统一中介层）", () => {
    // 合并发生在 lib/payOrders.ts；页面绕过它去拉 /api/pay/afdian/orders
    // 就等于把「其实有两张表」这件事又漏回前端。
    assert.doesNotMatch(page, /\/api\/pay\/afdian\/orders\?(page|$)/,
      "列表必须走 GET /api/pay/orders，不要直接请求爱发电那条");
  });

  it("Waffo 分支下的说明不再声称「只列爱发电订单」", () => {
    // 列表合流之前那句话是对事实的准确描述；合流之后它是错的，
    // 会让走 Waffo 的用户以为自己的单没有记录。
    assert.doesNotMatch(page, /只列爱发电充值订单/,
      "列表已经合并，这句话与事实相反");
    assert.match(page, /\{channel === "waffo" && \(/, "Waffo 专属说明仍要按渠道分支显示");
  });
});

/* ================================================================== */
/* 6. 内联脚本是字符串：反引号会截断（这个项目踩过两次的坑）           */
/* ================================================================== */

describe("内联脚本：不许出现裸反引号", () => {
  it("pageScript 的模板字符串内部没有反引号", () => {
    const tpl = scriptTemplate(page);
    // 模板里允许出现 "${"，但不允许再出现一个反引号——它会把字符串提前截断
    assert.equal((tpl.match(/`/g) || []).length, 0, "模板字符串里出现了反引号，会把脚本截断");
  });

  it("整段脚本能被 JS 引擎解析（用真的模板求值结果做语法检查）", () => {
    for (const ch of ["afdian", "waffo"] as const) {
      const js = renderScript(ch);
      // new Function 会在构造时做语法解析，语法坏了这里直接抛
      assert.doesNotThrow(() => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        new Function(js + "\n;return 1;");
      }, `channel=${ch} 时脚本有语法错误`);
    }
  });
});
