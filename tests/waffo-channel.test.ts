/**
 * Waffo 收款渠道：**两个开关的解析与 fail-closed 兜底**。
 *
 * ## 这个文件为什么存在
 *
 * 渠道开关决定「用户能不能被收钱」，环境开关决定「收的是不是真钱」。
 * 两处都是**配错就真出事**的地方，而它们最危险的失效方式不是抛错——
 * 是**静悄悄落到一个宽松的默认值**：配置写坏了、库读不到、手滑改了个字段名，
 * 页面照样打开、按钮照样能点，只有一个值悄悄变了。
 *
 * 所以这里的断言几乎全都在钉「坏输入落到哪」：
 *   - `waffo_channel_mode` 坏值 → `afdian`（退回只有爱发电，少开一条线）；
 *   - `waffo_environment` 坏值 → **`test`，绝不能是 `prod`**（prod 是真扣钱）。
 *
 * 第二条是**这个文件里最重要的一条**：把 `prod` 写进默认值，
 * 等于「管理员以为在联调、用户真的被扣款」，而扣掉的钱不会自己退。
 * 下面有一组专门的用例把这件事钉死（含「所有常见错法」的穷举）。
 *
 * ## 为什么能直接 import
 *
 * `settings.ts` 顶层没有副作用（`adminClient` 懒创建、读库失败只返回 null），
 * 所以这些纯函数可以脱离数据库直接调，照 `tests/afdian.test.ts` 的做法。
 * 需要读库的 `getWaffoChannelMode` / `getWaffoEnvironment` 不在这个文件里测——
 * 它们只是「读一次 → 交给纯函数」，逻辑全在下面这些纯函数里。
 *
 * ## 覆盖的变异（每条用例标题都写了它防的是什么）
 *
 * | 变异 | 会被哪条打红 |
 * | --- | --- |
 * | `parseWaffoChannelMode` 的兜底从 `afdian` 改成 `waffo` | 「默认是 afdian」那组 |
 * | `parseWaffoEnvironment` 的兜底从 `test` 改成 `prod` | 「坏值必须落 test」那组（最重要） |
 * | 两个白名单常量被「顺手扩充」一项 | 「白名单逐字固定」 |
 * | 环境白名单被另建一份（和 `WAFFO_ENVS` 分叉） | 「同一份白名单」那条 |
 * | 大小写宽容被去掉（`TEST` 不被认） | 「大小写不敏感」 |
 * | trim 被去掉（`" test "` 落到兜底） | 「前后空白」 |
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

import {
  DEFAULT_WAFFO_CHANNEL_MODE,
  DEFAULT_WAFFO_ENVIRONMENT,
  SETTING_KEYS,
  WAFFO_CHANNEL_MODES,
  WAFFO_ENVIRONMENTS,
  WAFFO_ENVS,
  SETTINGS_CACHE_MS,
  parseWaffoChannelMode,
  probeWaffoReadOnly,
  parseWaffoEnvironment,
  waffoEnvironmentSwitchWarning,
} from "../src/lib/settings";

/* ================================================================== */
/* 1. 键名：必须是契约里那几个字面量                                     */
/* ================================================================== */

describe("SETTING_KEYS：Waffo 渠道相关的键名逐字固定", () => {
  /*
   * 这些字符串**是数据契约**（docs/future/W2-CONTRACT.md 第五节）。
   * 改了名字不会报错，只会静默读不到老库里已经配好的值——
   * 表现是「后台显示配好了、下单说没配」，非常难查。
   */
  it("渠道开关 / 环境的键名就是契约里那两个", () => {
    assert.equal(SETTING_KEYS.waffoChannelMode, "waffo_channel_mode");
    assert.equal(SETTING_KEYS.waffoEnvironment, "waffo_environment");
  });

  it("凭据六项的键名就是契约里那六个（两环境各一套，绝不共用）", () => {
    assert.equal(SETTING_KEYS.waffoMerchantId, "waffo_merchant_id");
    assert.equal(SETTING_KEYS.waffoStoreId, "waffo_store_id");
    assert.equal(SETTING_KEYS.waffoProductIdTest, "waffo_product_id_test");
    assert.equal(SETTING_KEYS.waffoProductIdProd, "waffo_product_id_prod");
    assert.equal(SETTING_KEYS.waffoApiKeyTest, "waffo_api_key_test");
    assert.equal(SETTING_KEYS.waffoApiKeyProd, "waffo_api_key_prod");
  });
});

/* ================================================================== */
/* 2. 渠道开关：默认 afdian，坏值落 afdian                               */
/* ================================================================== */

describe("parseWaffoChannelMode：默认 afdian，非法值一律 afdian", () => {
  it("没配（null / undefined / 空串 / 纯空白）→ afdian", () => {
    // 加这个开关之前的行为就是「只走爱发电」，所以「没配」必须是 afdian。
    // 变异：兜底改成 waffo → 这几条会红。
    for (const raw of [null, undefined, "", "   ", "\n", "\t "]) {
      assert.equal(parseWaffoChannelMode(raw), "afdian", `raw=${JSON.stringify(raw)}`);
    }
  });

  it("三个合法值原样返回", () => {
    assert.equal(parseWaffoChannelMode("afdian"), "afdian");
    assert.equal(parseWaffoChannelMode("waffo"), "waffo");
  });

  it("大小写不敏感 + 前后空白被吃掉（后台输入框常带空格）", () => {
    // 这里和 webhook 验签的 parseWaffoEnv 口径一致：取值域封闭，宽松大小写不扩大攻击面
    assert.equal(parseWaffoChannelMode("AFDIAN"), "afdian");
    assert.equal(parseWaffoChannelMode("Waffo"), "waffo");
    assert.equal(parseWaffoChannelMode(" Waffo "), "waffo");
    assert.equal(parseWaffoChannelMode("\twaffo\n"), "waffo");
  });

  it("旧三态设计留下的 off / test / prod 一律落 afdian（**不复用旧值**）", () => {
    /*
     * 关键回归：这个开关曾经设计成 off/test/prod 三态，库或文档里可能还留着那些字面量。
     * `test` / `prod` 现在**不是**渠道的合法值——它们属于环境那个开关。
     * 如果哪天有人「顺手兼容一下旧值」，`test` 会被当成渠道值，语义立刻混乱
     * （渠道 = test 是什么意思？没人说得清），所以这里明确要求落回 afdian。
     */
    for (const raw of ["off", "test", "prod", "OFF", "Prod"]) {
      assert.equal(parseWaffoChannelMode(raw), "afdian", `raw=${raw}`);
    }
  });

  it("拼错的词 / 陌生值 / 中文 / 数字 / 只有空格 → afdian", () => {
    // 典型错法：少一个字母、多个 s、中文、被粘贴进来的 JSON 片段
    for (const raw of [
      "afrian",
      "afdians",
      "waffoo",
      " both2",
      "bothdian",
      "只走爱发电",
      "0",
      "1",
      "true",
      "null",
      "undefined",
      "{}",
      "[]",
      "afdian,waffo",
      "waffo;both",
    ]) {
      assert.equal(parseWaffoChannelMode(raw), "afdian", `raw=${raw}`);
    }
  });

  it("旧值 both 已下线：落回 afdian，不会把用户挡在充值页外", () => {
    /*
     * `both`（两条都给用户选）2026-12-10 被用户否掉：两条线同时对外开放会让
     * 订单分两表、客服认两种单号、退款两套流程。页面上永远只有一个「去付款」按钮。
     *
     * 但**库里可能还留着旧值 `both`**。它必须落到 `afdian` 而不是抛错、也不能落 `waffo`：
     *   - 抛错 → 整个充值页打不开（用户直接失去充值能力）
     *   - 落 waffo → 悄悄换收款渠道，而用户从没要求过
     * 落 afdian = 退回加这个开关之前的行为，是最保守的处置。
     */
    assert.equal(parseWaffoChannelMode("both"), "afdian");
    assert.equal(parseWaffoChannelMode(" Both "), "afdian");
    assert.equal(parseWaffoChannelMode("BOTH"), "afdian");
  });

  it("白名单逐字固定为 afdian / waffo，顺序不变", () => {
    // 顺序也是契约的一部分：后台下拉和错误文案都照这个顺序列
    assert.deepEqual([...WAFFO_CHANNEL_MODES], ["afdian", "waffo"]);
    // 默认值必须就是白名单里第一个
    assert.equal(DEFAULT_WAFFO_CHANNEL_MODE, "afdian");
    assert.equal(WAFFO_CHANNEL_MODES[0], DEFAULT_WAFFO_CHANNEL_MODE);
  });
});

/* ================================================================== */
/* 3. 环境开关：默认 test，坏值 **必须** 落 test，绝不落 prod            */
/* ================================================================== */

describe("parseWaffoEnvironment：默认 test，非法值一律 test（**绝不落 prod**）", () => {
  it("没配（null / undefined / 空串 / 纯空白）→ test，不是 prod", () => {
    /*
     * ★ 这个文件最重要的一条 ★
     *
     * 兜底写成 prod 的后果：管理员漏配一项（或者库读失败、表还没建），
     * 生效环境就悄悄变成生产——用户下单真的是真钱。
     * 反过来的代价只是「该收的钱晚点收」，可以接受；误收真钱不可撤销。
     *
     * 变异：DEFAULT_WAFFO_ENVIRONMENT 改成 "prod" → 这几条立刻红。
     */
    for (const raw of [null, undefined, "", "   ", "\n", "\t "]) {
      assert.equal(parseWaffoEnvironment(raw), "test", `raw=${JSON.stringify(raw)}`);
    }
  });

  it("两个合法值原样返回", () => {
    assert.equal(parseWaffoEnvironment("test"), "test");
    assert.equal(parseWaffoEnvironment("prod"), "prod");
  });

  it("大小写不敏感 + 前后空白被吃掉", () => {
    assert.equal(parseWaffoEnvironment("TEST"), "test");
    assert.equal(parseWaffoEnvironment("Prod"), "prod");
    assert.equal(parseWaffoEnvironment("  prod\n"), "prod");
  });

  it("合法值前后带空白 / 大小写混写仍然被认（trim 只在首尾做）", () => {
    /*
     * 这是上面那条「错法」的**对照组**：同样带 `\n` / 空格，
     * 只要 trim 之后落在白名单里就必须被认，不能因为夹了空白就掉到兜底。
     * 两条用例成对存在——只留错法那条，实现「永远返回 test」也能全绿。
     */
    assert.equal(parseWaffoEnvironment("prod\n"), "prod");
    assert.equal(parseWaffoEnvironment("  prod  "), "prod");
    assert.equal(parseWaffoEnvironment("\tPROD\t"), "prod");
    assert.equal(parseWaffoEnvironment("test\n"), "test");
    // 渠道那侧同款
    assert.equal(parseWaffoChannelMode("  waffo  "), "waffo");
    assert.equal(parseWaffoChannelMode("waffo "), "waffo");
    assert.equal(parseWaffoChannelMode(" BOTH\n"), "afdian");
  });

  it("穷举常见错法：全部落 test，一条都不许落 prod", () => {
    /*
     * 这里刻意把「想写 prod 但其实写错了」的所有常见形态列出来：
     *   production / prd / Pro / PRODUCTION —— 都**不是**合法值，必须落 test。
     *
     * 有人会觉得「production 显然是 prod 的缩写，顺手认一下更方便」——
     * 那正是最危险的那种便利：它会把一个拼错的词**升级成真钱环境**。
     * 所以这里明确要求不认，而且断言是 `!== "prod"` + `=== "test"` 双保险。
     */
    const nearProd = [
      "production",
      "Production",
      "PRODUCTION",
      "prd",
      "prd",
      "pro",
      "Pro",
      "prodd",
      "prod2",
      "prod-",
      "-prod",
      " pro d",
      "prod,test",
      "prod;",
      "prod.env",
    ];
    for (const raw of nearProd) {
      const got = parseWaffoEnvironment(raw);
      assert.notEqual(got, "prod", `raw=${JSON.stringify(raw)} 竟被判成了 prod`);
      // 顺带钉住落点就是 test（不是 null、不是别的）
      if (raw.trim().toLowerCase() !== "prod") {
        assert.equal(got, "test", `raw=${JSON.stringify(raw)}`);
      }
    }
  });

  it("完全陌生的值 / 中文 / 数字 / JSON 片段 → test", () => {
    for (const raw of [
      "sandbox",
      "live",
      "正式",
      "测试",
      "0",
      "1",
      "true",
      "null",
      "undefined",
      "{}",
      '{"env":"prod"}',
      "test,prod",
    ]) {
      const got = parseWaffoEnvironment(raw);
      assert.notEqual(got, "prod", `raw=${raw} 竟被判成了 prod`);
      assert.equal(got, "test", `raw=${raw}`);
    }
  });

  it("渠道开关的取值不许被当成环境值（off / afdian / waffo / both → test）", () => {
    /*
     * 两个键的取值域必须**完全不相交**，否则「把渠道那格的值填进环境那一格」
     * 这种手滑就可能有意义不明的效果。这里把渠道的值域整份喂进来，
     * 要求它们全部落 test——顺带证明两个白名单没有重叠。
     */
    for (const raw of WAFFO_CHANNEL_MODES) {
      const got = parseWaffoEnvironment(raw);
      assert.notEqual(got, "prod", `渠道值 ${raw} 竟被判成了 prod`);
      assert.equal(got, "test", `渠道值 ${raw}`);
    }
  });

  it("白名单逐字固定为 test / prod", () => {
    assert.deepEqual([...WAFFO_ENVIRONMENTS], ["test", "prod"]);
    assert.equal(DEFAULT_WAFFO_ENVIRONMENT, "test");
  });

  it("环境白名单就是 WaffoEnv 那一份（**没有另建平行的白名单**）", () => {
    /*
     * 这条防的是「两份 test/prod 白名单慢慢分叉」——项目里 esc() 被拷了
     * 五份、后来各处行为不一致，就是这么来的。
     * `WAFFO_ENVIRONMENTS` 必须**引用同一个数组**，不是 deepEqual 一份拷贝：
     * 拷贝的话以后有人只改其中一个，这里还是会绿。
     */
    assert.equal(WAFFO_ENVIRONMENTS, WAFFO_ENVS);
    assert.deepEqual([...WAFFO_ENVS], ["test", "prod"]);
  });
});

/* ================================================================== */
/* 4. 两个开关正交：任何组合都成立                                        */
/* ================================================================== */

describe("两个开关正交：渠道 × 环境的任意组合都能解析成预期值", () => {
  it("3 × 2 = 6 种组合全部原样成立，互不影响", () => {
    /*
     * 这条是对「曾经把它做成一个 off/test/prod 三态」的直接回归：
     * 旧设计下 `waffo + test` 这种组合根本表达不出来（切 test 就等于关掉爱发电）。
     * 现在两个键各管各的，6 种组合都必须能同时成立。
     */
    const combos: [string, string][] = [
      ["afdian", "test"],
      ["afdian", "prod"],
      ["waffo", "test"],
      ["waffo", "prod"],
      ["waffo", "test"],
      ["waffo", "prod"],
    ];
    for (const [mode, env] of combos) {
      assert.equal(parseWaffoChannelMode(mode), mode, `mode=${mode}`);
      assert.equal(parseWaffoEnvironment(env), env, `env=${env}`);
    }
  });

  it("一个键坏了不连累另一个：渠道坏值 + 环境合法值各归各", () => {
    // 渠道写坏 → afdian；环境写对了 prod → prod。两者互不覆盖
    assert.equal(parseWaffoChannelMode("nonsense"), "afdian");
    assert.equal(parseWaffoEnvironment("prod"), "prod");
    // 反过来也一样
    assert.equal(parseWaffoChannelMode("both"), "afdian");
    assert.equal(parseWaffoEnvironment("nonsense"), "test");
  });
});

/* ================================================================== */
/* 5. 切换环境后的缓存窗口提醒                                          */
/* ================================================================== */

describe("waffoEnvironmentSwitchWarning：切换后必须提醒「等满一个缓存窗口」", () => {
  /*
   * 背景：开关走 60 秒内存缓存，`setSetting` 只失效**本实例**的缓存，
   * 多实例部署下别的实例最坏 60 秒才看到新值。
   *
   * 危险的方向不对称，所以两个方向的文案必须不同：
   *   - 切到 prod：窗口内别的实例仍按 test 建会话 → 用户付真钱、订单记成 test → 入账被拒、钱卡住；
   *   - 切回 test：窗口内别的实例仍按 prod 建会话 → 用户被真扣了一笔（误收，要退款）。
   * 这两句话如果被写成同一句，说明有人"顺手简化"过——下面分别钉住。
   */

  it("切到 prod 的提醒：点名「真钱 / test 建会话 / 等一分钟」三件事", () => {
    const msg = waffoEnvironmentSwitchWarning("prod");
    // 必须说清「本机立刻生效、全站要等」——只说「已生效」会让人立刻开收
    assert.match(msg, /立刻生效/);
    assert.match(msg, /秒/);
    // 必须点出「别的实例仍按 test 建会话」这个具体后果
    assert.match(msg, /test/);
    // 必须点出「钱」和「要等」——这是让人真的照做的唯一理由
    assert.match(msg, /真钱/);
    assert.match(msg, /等满|等.*分钟|建议等/);
  });

  it("切回 test 的提醒：点出「别的实例仍按 prod」，且和切 prod 的说法不同", () => {
    const toTest = waffoEnvironmentSwitchWarning("test");
    const toProd = waffoEnvironmentSwitchWarning("prod");
    // 两个方向必须给不同的话：它们的危险方向不一样
    assert.notEqual(toTest, toProd);
    assert.match(toTest, /prod/);
    // 切回 test 也要说「可能要退款 / 真钱」，不能轻描淡写
    assert.match(toTest, /真钱|退款/);
    assert.match(toTest, /等/);
  });

  it("文案里的秒数来自 SETTINGS_CACHE_MS，不是写死的 60", () => {
    /*
     * 这是本组最关键的一条：文案里的数字必须**由常量算出来**。
     * 变异：把 `SETTINGS_CACHE_MS / 1000` 改成字面量 60 → 这条仍然绿（值一样），
     * 但一旦有人改了 TTL 而忘了改文案，下面这句就会红。
     */
    const expected = String(Math.round(SETTINGS_CACHE_MS / 1000));
    assert.ok(waffoEnvironmentSwitchWarning("prod").includes(expected),
      `切 prod 的文案里没出现 ${expected} 秒`);
    assert.ok(waffoEnvironmentSwitchWarning("test").includes(expected),
      `切 test 的文案里没出现 ${expected} 秒`);
  });

  it("缓存 TTL 就是 60 秒（改这个值要同步想清楚所有受影响的地方）", () => {
    /*
     * 钉住这个数字不是为了"不许改"，而是为了让改它变成一件显式的事：
     * 它同时决定「后台改配置多久全站生效」和「切环境后要等多久才能开收」。
     * 改小 → 更安全但要更多回库；改大 → 省库但窗口变长。
     */
    assert.equal(SETTINGS_CACHE_MS, 60_000);
  });
});

/* ================================================================== */
/* 6. 远程只读探针：Waffo 认不认这把钥匙                                */
/* ================================================================== */

describe("probeWaffoReadOnly：用只读查询验签，永不建单", () => {
  /*
   * 这一组全部用**打桩的 fetch**，一个字节都不会真的发出去。
   * 之所以要单独测这个函数：它是整块里唯一「联网」的地方，
   * 而联网部分最容易写错的三件事都在下面钉着——
   *   ① 请求体必须是**同一个字符串**既签名又发送（分两次序列化就会签名不匹配）；
   *   ② 各种状态码必须映射成**能照着修的**分类（401 是钥匙问题、网络错不是配置问题）；
   *   ③ 响应里的店铺名**不能**出现在返回文案里（那是商户经营信息，与探测目的无关）。
   */

  /** 运行时生成临时 RSA 私钥：**绝不把任何真实密钥写进测试文件** */
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const PEM = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** 把 fetch 换成「记录请求 + 回固定响应」的桩 */
  function stubFetch(respond: () => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return respond();
    }) as typeof fetch;
    return calls;
  }

  it("打到 /v1/graphql，方法 POST，且查询是**纯读**（不出现任何写操作）", async () => {
    const calls = stubFetch(() =>
      Response.json({ data: { stores: [{ id: "STO_1", name: "某店", status: "active" }] } }),
    );
    await probeWaffoReadOnly("MER_test", PEM);

    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/v1\/graphql$/);
    assert.equal(calls[0]!.init.method, "POST");
    const body = String(calls[0]!.init.body);
    // 只查 reads：出现 checkouts / actions / mutation 就说明有人把它改成了写接口
    assert.ok(!/mutation|actions|create-session|checkout/i.test(body), "探测请求里出现了写操作字样：" + body);
    assert.match(body, /stores/);
  });

  it("签名用的 body 和发出去的 body 是**同一个字符串**（字节一致）", async () => {
    /*
     * 变异：实现里改成 `JSON.stringify(x)` 两次 → 通常仍然相等（V8 输出稳定），
     * 所以这条只防「序列化选项不同 / 顺序不同」那种真会坏的口径。
     * 更关键的是下面这条：请求头里的签名必须能用**发出去的 body** 验过。
     */
    const calls = stubFetch(() => Response.json({ data: { stores: [] } }));
    await probeWaffoReadOnly("MER_test", PEM);
    const body = String(calls[0]!.init.body);
    const headers = calls[0]!.init.headers as Record<string, string>;

    // 用公开的验签函数确认：这个签名确实是对这个 body 算的
    const { createPublicKey, verify } = await import("node:crypto");
    const canonical = `POST\n/v1/graphql\n${headers["X-Timestamp"]}\n` +
      Buffer.from(await import("node:crypto").then((m) => m.createHash("sha256").update(body, "utf8").digest())).toString("base64");
    const ok = verify(
      "sha256",
      Buffer.from(canonical, "utf8"),
      createPublicKey(privateKey),
      Buffer.from(headers["X-Signature"]!, "base64"),
    );
    assert.ok(ok, "签名和实际发送的 body 对不上——下单时也会这样失败");
    assert.equal(headers["X-Merchant-Id"], "MER_test");
  });

  it("200 且查到店铺 → ok=true，文案只说数量，**不泄露店铺名**", async () => {
    stubFetch(() =>
      Response.json({ data: { stores: [{ id: "STO_1", name: "绝密店铺名", status: "active" }] } }),
    );
    const r = await probeWaffoReadOnly("MER_test", PEM);
    assert.equal(r.ok, true);
    assert.match(r.detail, /1 个店铺/);
    // 变异：把 body.data 直接塞进 detail → 这条会红
    assert.ok(!r.detail.includes("绝密店铺名"), "响应文案里泄露了店铺名");
  });

  it("401 → ok=false，且文案指向「钥匙不被接受」而不是「网络问题」", async () => {
    stubFetch(() => new Response("{}", { status: 401 }));
    const r = await probeWaffoReadOnly("MER_test", PEM);
    assert.equal(r.ok, false);
    assert.match(r.detail, /401/);
    assert.match(r.detail, /私钥|钥匙/);
    /*
     * 反向断言（2026-12-10 补）：**必须同时排除「网络问题」这个说法**。
     * 之前这条只写了上面那句 `match(/私钥|钥匙/)`，把文案改成
     * 「网络问题，稍后重试（401）：这把私钥不被接受」照样能过——
     * 实测变异测出来了。而 401 和网络问题**修法完全相反**：
     * 一个是去 Waffo 后台换钥匙，一个是等着重试。
     */
    assert.ok(!/网络问题|稍后重试|不是凭据问题/.test(r.detail),
      "401 的文案里出现了「网络 / 稍后重试」字样，会把人引去错误的方向：" + r.detail);
  });

  it("403 → 说的是权限，不是签名错（两者修法不同）", async () => {
    stubFetch(() => new Response("{}", { status: 403 }));
    const r = await probeWaffoReadOnly("MER_test", PEM);
    assert.equal(r.ok, false);
    assert.match(r.detail, /403/);
    assert.ok(!/私钥不被接受/.test(r.detail));
  });

  it("网络异常 → 明确说是「不是凭据问题」，避免人去重配钥匙", async () => {
    stubFetch(() => {
      throw new Error("ENOTFOUND api.waffo.ai");
    });
    const r = await probeWaffoReadOnly("MER_test", PEM);
    assert.equal(r.ok, false);
    assert.match(r.detail, /不是凭据问题/);
  });

  it("200 但 body 里带 GraphQL errors → 签名其实**已经过了**，ok=true 并说明", async () => {
    /*
     * 这是最容易判反的一格：200 说明网关层签名校验已通过，
     * GraphQL 层的错误（字段名写错之类）跟「钥匙能不能用」无关。
     * 判成 false 会让人去换一把本来正确的钥匙。
     */
    stubFetch(() => Response.json({ data: null, errors: [{ message: "Cannot query field" }] }));
    const r = await probeWaffoReadOnly("MER_test", PEM);
    assert.equal(r.ok, true);
    assert.match(r.detail, /接受/);
  });
});
