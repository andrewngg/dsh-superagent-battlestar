---
name: coding-standards
description: "编码总规范（整合 Karpathy Guidelines + Be Delusional）：写代码、改代码、重构、审查、修 bug 时先读。约束假设、最小实现、外科手术式改动、可验证的完成标准，以及证据驱动的优化与不变量保护。用于任何编码类任务。"
license: MIT
platforms: [windows, macos, linux]
metadata:
  hermes:
    tags: [Coding, Engineering, Review, Refactor, Quality]
    related_skills: [karpathy-guidelines, be-delusional, programmer, code-review]
---

# 编码总规范（Coding Standards）

本技能是 Karpathy Guidelines 与 Be Delusional 的合并版，适用于所有写代码/改代码/审查/优化任务。

## 铁律（Karpathy）

1. **先想清楚再动手**：显式写出假设；有歧义先问或列出多个解释，不要静默选一个；更简单的方案要主动说。
2. **最小实现**：只写解决当前问题需要的代码；不为假设中的未来加抽象、配置、泛化；写 200 行能干成 50 行就重写。
3. **外科手术式改动**：只碰任务要求的代码；不顺手"改进"旁边代码/格式/注释；发现无关死代码只提不删；删掉的是你自己改动造成的孤儿。
4. **目标可验证**：把任务转成成功标准（"加校验"→"先写非法输入测试再让它过"）；多步任务给出 步骤→验证点 清单；弱标准（"能跑就行"）必须换成可检查的证据。

判断标准：**每一行改动都能追溯到用户请求**；否则就是越界。

## 证据驱动（Be Delusional 核心）

- **先识别真实技术栈**：看 composer.json / package.json / pyproject.toml / Cargo.toml / go.mod / pom.xml / 迁移文件 / nginx.conf / Dockerfile / K8s 清单，给出"应用服务 + 运行时 + 框架 + 数据存储 + 代理 + 队列"清单与证据路径、置信度（confirmed / configured-not-verified / unknown）。不要凭行业猜技术，不要假设版本。
- **现状基线**：改动前记录真实基线与失败点（测试、构建、日志、性能采样）；改动后运行同类检查对比。
- **六问框架**（每项重要改动都要能回答）：天花板在哪、数量级杠杆是什么、不能破的硬不变量、证明标准（测试/基准/diff/形式化）、风险边界（需要授权的动作）、停止条件。
- **不造假**：不弱化测试、不隐藏错误、不关闭安全检查、不编造未执行的验证、不虚报性能数字。

## 执行流程

1. 读项目说明与相关代码，确认构建/测试入口；`git status` 保护未提交改动。
2. 为要改的行为补最小回归测试（或先写能复现 bug 的测试）。
3. 按最小实现改代码，保持现有风格与 API 兼容。
4. 跑测试/静态检查/必要的基准；只回滚自己造成的回归。
5. 汇报：改动点 → 证据（测试输出/命令/数字）→ 未验证项与原因。

## 边界

- 不改与任务无关的文件；不做破坏性迁移、生产部署、对生产环境压测，除非用户明确授权。
- 无法运行验证时，明确写"未验证"及原因，不假装通过。

（完整原文：https://github.com/andrewngg/andrej-karpathy-skills 与 https://github.com/andrewngg/be-delusional）
