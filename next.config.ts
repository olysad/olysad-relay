import type { NextConfig } from "next";

// 构建时写死一份时间戳，首页用来显示「这次部署是哪天的版本」。
// 本地 dev 就是启动时间；Vercel 上就是那次构建的时间。
const buildTime = new Date().toISOString();

const nextConfig: NextConfig = {
  // 代理会转发任意大小和形状的请求体，禁用 Next 的默认 body 限制
  experimental: {},
  env: {
    NEXT_PUBLIC_BUILD_TIME: buildTime,
  },
};

export default nextConfig;
