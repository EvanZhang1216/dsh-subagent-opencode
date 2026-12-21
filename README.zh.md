<div align="center">

# `dsh-subagent-opencode`

**面向 DeepSeek Harness (`dsh`) 的生产级双轨 OpenCode 代码执行插件**

*将 DeepSeek Harness 卓越的顶层规划与编排能力，与 OpenCode 内置 LSP 实时诊断的顶级代码执行力强强联合 —— 零源码侵入、完整多轮控制、安全中途纠偏、跨重启冷恢复。*

[![CI](https://github.com/EvanZhang1216/dsh-subagent-opencode/actions/workflows/ci.yml/badge.svg)](https://github.com/EvanZhang1216/dsh-subagent-opencode/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | **简体中文**

</div>

---

## 为什么做这个项目？

**DeepSeek Harness (`dsh`)** 擅长长程任务规划、上下文管理与多 Agent 编排；而 **[OpenCode](https://opencode.ai)** 拥有开源界领先的编码执行力（内置 **LSP 实时类型/编译诊断自检**、支持 75+ 模型提供方、原生 Client-Server 持久化架构）。

但 DSH 原生的 `ctx.subagents` 协议目前将所有外部进程后端（Claude Code / Codex / ACP）限制为 **One-shot（一次性执行）**，无法多轮追问、无法中途纠偏、也看不到中间的工具与 LSP 诊断反馈。

**`dsh-subagent-opencode`** 以**纯外部、零侵入 Cordis 插件包（标准 DSH Bundle）**的形态彻底打通两者：

- **零 Fork、抗 DSH 升级**：不修改任何 `deepseek-harness` 源码，所有 DSH 宿主契约收口于薄适配层 [`src/dsh-adapter/`](src/dsh-adapter/)。
- **双轨架构，鱼与熊掌兼得**：
  - **轨道 A（主力 — `ctx.tools`）**：注册统一多动作 `opencode` 工具，完整支持多轮续聊、跨重启冷恢复、状态机保护的安全 `steer` 纠偏、以及精炼的工具轨迹 + LSP 诊断摘要。
  - **轨道 B（标准兼容 — `ctx.subagents`）**：默认同时注册标准 One-shot `SubagentProvider`，无缝对接 `@deepseek-ai/dsh-tool-subagent`、子代理目录与并发容量控制。
- **生产级避坑兜底**：针对 `opencode serve` 社区已知边缘问题（`abort` 后子进程残留、`prompt_async` 并发插队丢消息、高并发 SSE 静默断流）内置完整恢复机制。

---

## 能力对比

| 核心能力 | DSH 官方外部子代理 (`acp` / `claude-code` / `codex`) | `dsh-subagent-opencode` |
| :--- | :---: | :---: |
| **多轮持续开发 (`followup`)** | 仅 One-shot | **完整支持** |
| **DSH 重启后冷恢复** | 不支持 | **磁盘持久化 Session 索引自动恢复** |
| **安全中途纠偏 (`steer`)** | 仅整体取消 | **状态机保护的安全 `steer`** |
| **LSP 实时诊断与工具轨迹** | 仅返回最终文本 | **精炼工具轨迹 + LSP 诊断摘要** |
| **统一透传模型 / 中转网关 / Key** | 各 CLI 独立配置 | **从 DSH 统一透传（绝不明文落盘）** |
| **运行环境隔离** | 依赖宿主环境 | **默认 XDG 隔离（支持开关继承）** |
| **兼容原生 `ctx.subagents` 生态** | 支持 | **支持（轨道 B 默认开启）** |

---

## 系统架构

```mermaid
flowchart TD
    DSH["DeepSeek Harness Host (Cordis Context)"] --> Adapter["DshHostAdapter (src/dsh-adapter/)"]
    Adapter --> TrackA["轨道 A (主力): ctx.tools — opencode"]
    Adapter --> TrackB["轨道 B (兼容): ctx.subagents — opencode"]

    TrackA --> SM["OpenCodeSessionManager\n(状态机 · 冷恢复 · 安全 Steer · SSE 摘要)"]
    TrackB --> SM

    SM --> Server["OpenCodeServerManager\n(托管 opencode serve 生命周期)"]
    SM --> Cfg["IsolatedConfigBuilder\n(XDG 环境隔离 · 凭证透传)"]
    Server --> Subproc["ctx.subprocess.spawn\n(跨平台进程树级联清理)"]
    Subproc --> OC["OpenCode Headless Server\n(内置 LSP 诊断 · 全自动工具执行)"]
```

### 核心工程设计

1. **安全 `steer` 状态机**：绝不向正在执行工具的轮次裸调 `prompt_async`；先发 `abort` 并在 `steerAbortGraceMs` 内确认空闲，若底层子进程卡死则自动回收并重启 Server 走冷恢复，再投递纠偏指令。
2. **零明文落盘凭证透传**：优先通过 DSH 的 `ctx.credentials` 读取 `apiKeyEnv`，并以 `{env:OPENCODE_DSH_API_KEY_*}` 环境变量引用注入子进程，密钥**绝不写入磁盘上的 `opencode.json`**。
3. **严格遵守 DSH 插件与安全契约**：仅使用 Named Exports（规避 Cordis Loader 丢弃 `inject` 元数据），轨道 B 诊断严格脱敏并限制在 `4096` UTF-8 字节以内，进程生命周期全权交由 `ctx.subprocess` 实现 Windows/POSIX 跨平台清理。

---

## 快速开始

### 1. 环境准备

- **Node.js** `>= 22.0.0`
- 已安装 **DeepSeek Harness (`dsh`)**
- 本机安装 **OpenCode CLI**（或在插件配置中通过 `executablePath` 指定路径）：

```bash
curl -fsSL https://opencode.ai/install | bash
# 或
npm i -g opencode-ai
```

### 2. 在 DeepSeek Harness 中安装（零配置开箱即用！）

- **DSH Desktop 客户端**：打开 **设置 → 插件**，直接搜索并安装 `dsh-subagent-opencode`，启用后重启即可。
- **DSH CLI（`web` / `tui` / `headless` profile）**：

```bash
dsh plugin --profile web add dsh-subagent-opencode
# 如使用 tui profile：
# dsh plugin --profile tui add dsh-subagent-opencode
```

装完重启 DSH 即可直接开用 —— **插件会自动沿用你 DSH 里已有的 `DEEPSEEK_API_KEY`（默认使用 `deepseek/deepseek-flash`），完全不需要手动改任何配置文件！**

### 3. 可选：切换其他模型或自定义中转网关（`cordis.patch.yml`）

仅当你想给 OpenCode 换成 Claude / OpenAI / 自定义中转站，或直接复用本机 `opencode auth login` 登录态时才需要配置：

```yaml
- id: subagent-opencode
  name: 'dsh-subagent-opencode'
  config:
    defaultModel: 'anthropic/claude-sonnet-4-6'
    delegationMode: 'prefer' # 'prefer' | 'aggressive' | 'passive'
    inheritUserConfig: false # 设为 true 可直接复用本机 `opencode auth login`
    provider:
      id: 'anthropic'
      apiKeyEnv: 'ANTHROPIC_API_KEY'
      # 可选：自定义 OpenAI / Anthropic 兼容中转网关
      # baseURL: 'https://your-gateway.example.com/v1'
      # npm: '@ai-sdk/openai-compatible'
```

---

## 使用示例（轨道 A：`opencode` 工具）

主代理通过单一高内聚工具即可完成全部编排（极省上下文 Token）：

```jsonc
// 1. 在当前工作区启动编码任务（支持同步等待或 background 后台执行）
{ "action": "start", "label": "auth-refactor", "prompt": "重构 JWT 刷新逻辑并修复所有 TypeScript 报错。" }

// 2. 基于 session_id 多轮追问（DSH 重启后自动冷恢复）
{ "action": "followup", "session_id": "ses_1", "prompt": "补充 token 过期场景的单元测试。" }

// 3. 对运行中的后台任务安全纠偏
{ "action": "steer", "session_id": "ses_1", "prompt": "先不要写 e2e 测试，只补齐核心单测即可。" }

// 4. 查询执行进度、近期工具轨迹与 LSP 诊断摘要
{ "action": "status", "session_id": "ses_1" }

// 5. 自适应 SDD 波次编排（自动校验 owns_files 冲突 + 并行执行 + 零轮询汇聚 + 确定性门禁）
{
  "action": "run_wave",
  "wave_name": "Wave 1: 核心模块",
  "verify_cmd": "npm run typecheck",
  "tasks": [
    { "id": "graph", "owns_files": ["src/graph.ts"], "prompt": "读取 src/types.ts 并实现 src/graph.ts。" },
    { "id": "journal", "owns_files": ["src/journal.ts"], "prompt": "读取 src/types.ts 并实现 src/journal.ts。" }
  ]
}

// 6. 或手动零轮询汇聚后台会话
{ "action": "wait", "session_ids": ["ses_1", "ses_2"], "wait_mode": "all" }

// 7. 列出全部托管会话 / 终止当前轮次（可选清理临时 worktree）
{ "action": "list" }
{ "action": "stop", "session_id": "ses_1", "cleanup_worktree": true }
```

---

## 工程边界：何时单 Agent vs 何时用 OpenCode（SDD）

多 Agent 编排并非银弹——在同模型强耦合单文件上强行切分反而会增加编排开销。`dsh-subagent-opencode` 默认采用 **`delegationMode: 'selective'`**，遵循 **SDD（Subagent-Driven Development）** 工程边界：

- **留在 DSH（单 Agent）**：局部小改、单文件微调或强耦合小脚本。
- **委派给 OpenCode（SDD 波次）**：
  1. **异构模型协同**：DSH 负责规划、拆解与审代码（如 DeepSeek），OpenCode 挂载顶级编程模型（如 Claude Sonnet/Opus、Codex）执行重活。
  2. **解耦并行波次**：先将共享接口/规范写入磁盘（`SPEC.md` / `src/types.ts`），对互不冲突的模块并行发起 `background: true`（同仓库改共享文件加 `worktree: true`），再通过一次 `action: "wait"` 零轮询汇聚结果。
  3. **写-审分离与主上下文保护**：把海量终端报错和编译调试隔离在 OpenCode 内，DSH 以全新上下文独立复核 `Structured Handoff` 与 diff。

---

## 配置项参考

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `executablePath` | `string` | 自动查找 `PATH` | 显式指定 `opencode` 可执行文件路径。 |
| `defaultModel` | `string` | — | 默认模型（`provider/model-id` 格式，如 `anthropic/claude-sonnet-4-6`）。 |
| `provider` | `object` | — | 提供方/中转网关配置：`{ id, baseURL?, apiKeyEnv?, npm?, models? }`。 |
| `inheritUserConfig` | `boolean` | `false` | 为 `false` 时隔离 `XDG_CONFIG_HOME` / `XDG_DATA_HOME`，避免本机配置干扰。 |
| `stateDir` | `string` | `~/.dsh/plugins/dsh-subagent-opencode` | 隔离配置与持久化 `sessions.json` 存放目录。 |
| `toolName` | `string` | `'opencode'` | 轨道 A 注册到 `ctx.tools` 的工具名称。 |
| `delegationMode` | `'selective' \| 'prefer' \| 'aggressive' \| 'passive'` | `'selective'` | 控制向 `ctx.systemPrompt` 注入的 SDD 委派策略：`'selective'` 按场景触发（默认）；`'prefer'` 优先委派中大型编码；`'aggressive'` 强制委派；`'passive'` 不注入引导。 |
| `enableSubagentProvider` | `boolean` | `true` | 是否同时启用轨道 B（注册到 `ctx.subagents`）。 |
| `providerName` | `string` | `'opencode'` | 轨道 B 在 `ctx.subagents` 上的注册名。 |
| `hostname` | `string` | `'127.0.0.1'` | 托管 `opencode serve` 绑定的本地地址。 |
| `port` | `number` | 随机空闲端口 | 固定端口；省略时自动分配空闲回环端口。 |
| `startupTimeoutMs` | `number` | `15000` | `opencode serve` 启动就绪超时时间（ms）。 |
| `disposeGraceMs` | `number` | `3000` | 进程终止 `SIGTERM` → `SIGKILL` 宽限时间（ms）。 |
| `steerAbortGraceMs` | `number` | `4000` | `steer` 中断后等待停稳的超时阈值，超时则自动回收重建 Server（ms）。 |
| `sseWatchdogMs` | `number` | `30000` | SSE 事件流空闲看门狗检测间隔（ms）。 |
| `turnTimeoutMs` | `number` | — | 可选协作式工具超时预算（ms）。 |
| `maxOutputChars` | `number` | `8000` | 单轮回传给父代理的最大输出字符数（默认 8000，超长时保留头尾摘要以控制主上下文成本）。 |
| `maxPromptChars` | `number` | `6000` | 单次委派 `prompt` 长度硬上限（`0` 表示不限制），杜绝巨型单次 prompt，倒逼共享契约落盘后拆小任务派发。 |
| `enableMonitor` | `boolean` | `true` | 是否启动插件内置的零依赖 **Live Monitor 实时进度看板**（默认 `http://127.0.0.1:4099`，实时查看工具时间线、LSP 诊断、耗时并支持一键 Stop）。 |
| `monitorPort` | `number` | `4099` | Live Monitor 优先监听的本地端口（端口被占用时自动回退到随机空闲端口）。 |
| `autoBackgroundMs` | `number` | `0` | 可选超时自动转后台阈值（ms）：同步轮次超过该时长自动无感切入后台继续运行并返回句柄（默认 `0` 关闭）。 |
| `maxTurnsPerSession` | `number` | `8` | 单会话建议轮次上限，达到后触发 `TURN_BUDGET_REACHED` 告警提醒验收或升级给人类决策。 |
| `stallThresholdMs` | `number` | `180000` | 运行中会话完全无任何 SSE 事件的超时阈值（ms），超时触发 `SESSION_STALLED` 告警并在面板高亮。 |
| `maxConcurrentSessions` | `number` | `3` | 普通并行任务最大槽位数（`0` 表示不限制）；人类 `followup`/`steer` 额外享有 `+1` 高优先级保底槽位。 |
| `env` | `Record<string, string>` | `{}` | 额外显式注入子进程的环境变量。 |

---

## 本地开发与测试

本项目**零运行时外部依赖**，内置基于 Node 22 `node:test` 与本地 Mock HTTP/SSE Server 的完整测试套件：

```bash
git clone https://github.com/EvanZhang1216/dsh-subagent-opencode.git
cd dsh-subagent-opencode
npm install

npm run typecheck   # 严格 TypeScript 类型检查
npm test            # 单元测试 + 本地 Mock HTTP/SSE 集成测试
npm run build       # 构建 dist/ ESM 产物与 .d.ts 类型声明
```

---

## Roadmap

- [x] 双轨 Cordis 插件（`ctx.tools` 持续会话 + `ctx.subagents` 标准 One-shot）
- [x] 持久化 Session 索引与跨重启自动冷恢复
- [x] 安全 `steer` 状态机与 Server 卡死自动回收重建
- [x] 默认 XDG 环境隔离与零明文落盘凭证透传
- [x] 可选的按 Session 维度 git worktree 目录隔离助手（`worktree: true` / `cleanup_worktree: true`）
- [x] 零轮询并行波次汇聚（`action: "wait"`）与 `maxPromptChars` 契约落盘硬护栏
- [ ] 适配 DSH 未来原生工具流式进度回调
- [ ] 可插拔多执行器适配器（如在 OpenCode 之外平滑扩展 Pi RPC 后端）

---

## 开源协议

[MIT](LICENSE) © 2026 [EvanZhang1216](https://github.com/EvanZhang1216)
