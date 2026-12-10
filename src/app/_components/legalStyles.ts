/**
 * 法律页（条款 / 隐私 / AUP）专用的排版样式。
 *
 * 为什么不并进 `shellCss`：那套是全站每个页面都注入的（含登录、聊天），
 * 长文排版规则（h2 编号、列表、表格）在表单和聊天页上一行都用不到。
 * 按需 import 注入，和 `formCss` / `chatCss` 是同一个套路。
 *
 * 类名统一 `lg-` 前缀，不和 `sh-` / `auth-` / `dash-` 打架。
 *
 * 硬要求（手机上）：
 *  - 正文 16px、行高 1.75 —— 法律文本是要被逐条读的，不能为了"看着紧凑"压到 13px；
 *  - 最大宽度 760px，超过就不是给人读的了；
 *  - 目录用锚点，底部留 48px，让最后一个字不贴着屏幕边；
 *  - **浅色**：老版 Safari 深色模式下 `#1f2328` 文字配白底才是可读的，不要反色。
 */
export const legalCss = `
.lg-wrap {
  max-width: 760px;
  margin: 0 auto;
  padding: clamp(20px, 5vw, 40px) clamp(16px, 4vw, 24px) 64px;
  line-height: 1.75;
  font-size: 16px;
  color: #1f2328;
}
.lg-wrap h1 { font-size: 26px; line-height: 1.3; margin: 0 0 6px; }
.lg-meta { color: #8b949e; font-size: 13px; margin: 0 0 26px; }
.lg-lead {
  background: #f6f8fa; border: 1px solid #e5e8ec; border-radius: 10px;
  padding: 14px 16px; margin: 0 0 28px; font-size: 15px; line-height: 1.7;
}
.lg-wrap h2 {
  font-size: 18px; margin: 34px 0 10px; padding-top: 6px;
  border-top: 1px solid #eef1f4;
}
.lg-wrap h2:first-of-type { border-top: 0; padding-top: 0; }
.lg-wrap h3 { font-size: 15.5px; margin: 20px 0 6px; }
.lg-wrap p { margin: 0 0 12px; }
.lg-wrap ul, .lg-wrap ol { margin: 0 0 12px; padding-left: 22px; }
.lg-wrap li { margin: 0 0 6px; }
.lg-wrap a { color: #0969da; text-decoration: none; }
.lg-wrap a:hover { text-decoration: underline; }
.lg-wrap code {
  background: #f6f8fa; border-radius: 4px; padding: 1px 5px;
  font-family: ui-monospace, Menlo, monospace; font-size: 13.5px;
}
.lg-wrap strong { font-weight: 600; }

/* 目录：手机上太长，收成两列小字；桌面端一行排开 */
.lg-toc {
  display: flex; flex-wrap: wrap; gap: 6px 14px;
  margin: 0 0 30px; padding: 12px 14px;
  background: #fafbfc; border: 1px solid #e5e8ec; border-radius: 10px;
  font-size: 13.5px;
}
.lg-toc a { color: #57606a; }
.lg-toc a:hover { color: #1f2328; }

/* 表格：手机上必须能横滑，不许把整页撑出横向滚动 */
.lg-tablewrap { overflow-x: auto; margin: 0 0 16px; -webkit-overflow-scrolling: touch; }
.lg-wrap table { border-collapse: collapse; width: 100%; font-size: 14px; }
.lg-wrap th, .lg-wrap td {
  border: 1px solid #e5e8ec; padding: 8px 10px; text-align: left; vertical-align: top;
}
.lg-wrap th { background: #f6f8fa; font-weight: 600; white-space: nowrap; }

`;
