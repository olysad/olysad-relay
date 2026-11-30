import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 代理会转发任意大小和形状的请求体，禁用 Next 的默认 body 限制
  experimental: {},
};

export default nextConfig;
