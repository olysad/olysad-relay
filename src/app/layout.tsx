import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "olysad-relay",
  description: "AIHubMix 反向代理，带用量统计与管理面板",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body style={{ margin: 0 }}>{children}</body>
    </html>
  );
}
