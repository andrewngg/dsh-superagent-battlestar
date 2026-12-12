---
name: uiux-design
description: "UI/UX 设计总规范（整合 Impeccable + Taste Skill + UI/UX Pro Max）：做页面、界面、组件、配色、字体、布局、动效、交互评审时先读。既保证设计质量与视觉品味，也保证可实现、可访问、响应式。任何涉及'看起来怎样/怎么交互'的任务都必须同时遵守 coding-standards。"
license: MIT
platforms: [windows, macos, linux]
metadata:
  hermes:
    tags: [Design, UI, UX, Frontend, Accessibility, Motion]
    related_skills: [impeccable, taste-skill, ui-ux-pro-max, coding-standards]
---

# UI/UX 设计总规范（UI/UX Design）

本技能合并 Impeccable（生产级实现）、Taste Skill（反套路的视觉品味）、UI/UX Pro Max（按优先级的可用性规则库）。

## 与编码规范的关系（强制）

- **UI/UX 任务必须同时加载 coding-standards**：设计稿最终是代码，落码时遵守最小实现、外科手术式改动、可验证标准。
- 设计判断优先，但实现质量不接受"反正是设计任务"的借口。

## 开工前

1. **识别项目与栈**：看 package.json / next.config / pubspec.yaml / composer.json / *.xcodeproj；确认是 web、移动端（iOS/Android）还是桌面；不要假设技术栈。
2. **找现有设计系统**：读 token/theme/全局 CSS/一个代表性组件；有 token 就沿用，别重造。
3. **确认场景类型**：营销页/品牌页（设计即产品）vs 产品界面/后台/工具（设计服务产品）；两类取舍不同。新项目没有品牌色时，先定一个种子色再展开 OKLCH 调色板。

## 设计质量线（Impeccable）

- **对比度**：正文 ≥4.5:1，大字 ≥3:1；占位符同样 4.5:1。灰字压彩底最显脏，改用同色相深色或文字透明度。
- **排版**：正文行长 65–75ch；字体按对比轴搭配（衬线+无衬线、几何+人文），别配两种相近的无衬线；hero 最大 clamp ≤6rem；display 字距 ≥-0.04em；标题用 `text-wrap: balance`。
- **布局**：flex 处理一维、grid 处理二维；响应式网格用 `repeat(auto-fit, minmax(280px, 1fr))`；卡片是懒答案、嵌套卡片永远错；z-index 用语义层级，不用 9999。
- **动效**：有意图、属于设计的一部分；缓动用指数 ease-out，不用 bounce/elastic；每个动画都要 `prefers-reduced-motion` 兜底；内容默认可见，不要把可见性押在过渡类上。
- **交互**：dropdown 别放在 overflow:hidden 容器里被裁切，用 dialog/popover/portal；键盘可达、焦点可见。
- **新项目避开 AI 味**：拒绝奶油/沙色/米色大底、拒绝默认暖灰、拒绝 emoji 当图标、拒绝纯装饰动画。

## 可用性优先级（UI/UX Pro Max）

按 1→10 排优先级检查：可访问性（对比度、alt、键盘、aria）→ 触控（≥44×44、8px 间距、加载反馈）→ 性能（WebP/AVIF、懒加载、CLS<0.1）→ 风格一致性 → 响应式（移动优先、无横向滚动、不禁缩放）→ 排版与颜色 token → 动效（150–300ms、有语义）→ 表单反馈（可见标签、错误就近、渐进披露）→ 导航（返回可预期、底部导航≤5、深链）→ 图表（图例、tooltip、不单靠颜色）。

## 交付流程

1. 先给设计系统：product 类型 → 风格 → 色板 → 字体 → 间距/圆角/阴影 → 关键组件状态。
2. 再实现真实可运行代码（不是原型）；保持响应式与暗色模式一致性。
3. 自检并留证据：截图（桌面+移动）、对比度数值、键盘走查、无横向滚动；发现问题先修再交付。
4. 汇报：设计决策 → 实现位置 → 证据 → 未验证项。

## 边界

- 纯后端/API/基础设施任务不需要本技能，除非任务会改变"看起来/用起来"的体验。
- 不新增依赖、不改无关页面；改动范围以任务为限。

（完整原文：https://github.com/andrewngg/impeccable 、https://github.com/andrewngg/taste-skill 、https://github.com/andrewngg/ui-ux-pro-max-skill）
