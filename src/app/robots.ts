import type { MetadataRoute } from "next";

/*
 * robots.txt：只管爬虫规矩，**不放任何密钥或内部路径**。
 *
 * 有这个文件的两个原因：
 *   1. 以前站点没有 robots.txt，爬虫打过来会落到 [...path] 网关，
 *      拿到 401 的 JSON，会被当成「站点坏了」；
 *   2. 明确告诉搜索引擎别去爬控制台和接口——
 *      /admin、/console、/dashboard、/api 这些本来就要登录，
 *      让它们进索引只会暴露站点的内部结构。
 *
 * 注意：这里的 disallow 只是「请求别爬」，不是访问控制。
 * 真正的门还是网关鉴权（见 [...path]/route.ts 与 lib/keys.ts）。
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/admin", "/console", "/dashboard", "/api/", "/v1/", "/v1beta/"],
      },
    ],
  };
}
