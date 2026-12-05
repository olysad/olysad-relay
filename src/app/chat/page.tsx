/**
 * 网页对话页（/chat）。
 *
 * ## 这一页是什么
 *
 * 一个**纯文本**的聊天框：模型下拉 + 消息列表 + 输入框。第一阶段范围是
 * 2026-12-05 用户明确划的——**只做纯文本框聊天的打通**，
 * 不做联网搜索、不做图片 / 多模态、不做附件 / 语音、不做会话列表。
 * 这些是**明确排除**，所以这里没有对应的按钮、开关或「功能开发中」占位。
 *
 * ## 结构（和 /dashboard 同一套写法）
 *
 *   - 服务端组件只做两件事：**认人**（没登录就 redirect 到 /login）和
 *     **注入样式**。页面的样子由客户端组件渲染，数据由浏览器 fetch 后端接口拿，
 *     避免服务端组件再去调自己的 API（多一次 HTTP 往返，还要自己带 Cookie）。
 *   - 站点外壳（左上角菜单 / 侧边栏 / 全局重置）由根布局的 `SiteShell` 统一套，
 *     这里不再包一层，也不重复注入 `shellCss`。
 *   - 样式是本目录的 `styles.ts`：复用 `_components/styles.ts` 的配色和写法，
 *     但类名走 `ch-` 前缀，不往那个被多处共用的文件里塞对话页的东西。
 *
 * ## 鉴权
 *
 * 用 `requireUser()`（`@/lib/session`，和 /dashboard 一样）而不是
 * `_components/session.server.ts` 的 `currentUser()`：后者是**布局层**的宽松读法，
 * 「读失败就当没登录」；页面自己该拦就拦，不能让人打开一个空壳页面。
 * 拦截由服务端完成，客户端组件一次都渲染不出来——不是靠前端跳转兜底。
 *
 * 带 `?next=` 登录完回到这里（AuthForm 只认站内路径）。
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import ChatClient from "./ChatClient";
import { chatCss } from "./styles";

export const metadata: Metadata = { title: "对话 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function ChatPage() {
  const me = await requireUser();
  if (!me) redirect("/login?next=%2Fchat");

  return (
    <>
      {/* 只注入本页样式。外壳的 shellCss 已经由根布局给过了 */}
      <style dangerouslySetInnerHTML={{ __html: chatCss }} />
      <main>
        {/*
          把用户名传进去只用于空态的问候（「和 xxx 开始对话」），
          不参与任何请求——身份完全靠 httpOnly Cookie。
        */}
        <ChatClient username={me.username} />
      </main>
    </>
  );
}
