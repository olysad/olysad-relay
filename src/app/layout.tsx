import type { Metadata, Viewport } from "next";
import SiteShell from "./_components/SiteShell";
import { ChunkReloadGuard } from "./_components/ChunkReloadGuard";

/*
 * 根布局只做三件事：中文 lang、全局重置、给页面套上站点外壳（左上角菜单 + 侧边栏）。
 * 各页面自己的 <style> / body 样式照旧由页面自带，这里不覆盖它们的排版。
 */
export const metadata: Metadata = {
  title: "olysad-relay",
  description: "AI 模型反向代理，带用量统计与管理控制台",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // 顶栏 56px + 内容，手机上不缩放；也避免横屏时字号乱跳
  maximumScale: 5,
  themeColor: "#ffffff",
};

/** 全局重置：所有页面共用一条底线，防横向滚动、防 iOS 输入框放大 */
/*
 * 关于 overflow-x：只在 body 上写 hidden，**不要同时写到 html 上**。
 * 两者都写会让 html 变成滚动容器，position:fixed 的顶栏 / 侧边栏在某些浏览器
 * （老版本 iOS Safari、部分 Android WebView）里会跟着页面内容一起滚，
 * 表现为「滑动时顶栏跑掉」。只写 body 就够挡住横向溢出。
 */
const resetCss = `
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { max-width: 100%; overflow-x: hidden; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei",
               "Segoe UI", Roboto, sans-serif;
  color: #1f2328;
  background: #fafbfc;
  -webkit-font-smoothing: antialiased;
}
/* 手指点按不要出现灰色高亮块 */
a, button, input, select, textarea { -webkit-tap-highlight-color: transparent; }
/* 图片 / 代码块不许把页面撑出横向滚动 */
img, svg, video { max-width: 100%; }
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <head>
        <style dangerouslySetInnerHTML={{ __html: resetCss }} />
      </head>
      <body>
        <SiteShell>{children}</SiteShell>
        {/* 部署后旧页面自愈：资源加载失败时自动刷新一次，见组件文件头 */}
        <ChunkReloadGuard />
      </body>
    </html>
  );
}
