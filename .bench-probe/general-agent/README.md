# 从零手写通用 Agent

配套教程：Agent Journey「项目实战」里的同名项目。代码目录和教程章节一一对应，内核不依赖任何第三方库。

## 运行

```bash
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"

export OPENAI_BASE_URL=https://api.deepseek.com   # 任何 OpenAI 兼容接口
export OPENAI_API_KEY=你的密钥
export LLM_MODEL=deepseek-chat

# 在自带的示例仓库里试。fixtures/shop 最小，有两条测试是挂的；
# fixtures/store 是一个小型电商后端（金额、优惠、库存、订单），留了三处缺陷，网站上的在线试用用的就是它
cd fixtures/shop
python -m agent.cli                                   # 交互模式
python -m agent.cli -p "有测试挂了，帮我修好" --allow "python -m pytest*"   # 无头模式
```

## 计划模式、斜杠命令、钩子、记忆整理

这四样都是在内核外面加的一层，内核的执行循环只多了两处调用钩子的代码。

```bash
> /plan 把订单金额的四舍五入改成银行家舍入     # 先只读地看代码、交出计划；你同意后才动手
> /review 只看 cart.py                        # 项目自己的命令：.agent/commands/review.md
> /dream                                      # 整理长期记忆：合并重复、清掉过时、改好标题
> /help
python -m agent.cli --dream                   # 不进交互模式，整理完就退出，适合放进定时任务
```

- **计划模式**靠权限校验强制：计划阶段任何会改东西的工具都会被拦下，不是在提示词里写一句「先别动手」。
- **斜杠命令**一个命令一个文件，正文里的 `$ARGUMENTS` 换成命令后面跟的内容。模型不知道有哪些命令，所以不占上下文。
- **钩子**配在 `.agent/hooks.json`，在工具执行前后跑一条你自己的命令：`pre_tool` 以退出码 2 结束表示拦下这一步，
  `post_tool` 的输出会接在工具结果后面交给模型。只有终端里启动时才读这个文件，评测和线上试用不读。

  ```json
  {"pre_tool":  [{"tool": "write_file", "command": "python scripts/guard.py"}],
   "post_tool": [{"tool": "edit_file",  "command": "ruff check --quiet $HOOK_PATH"}]}
  ```
- **记忆整理**由模型出方案、代码执行：编号不存在或一条被处理两次的操作会被丢掉，被合并和删除的原文先进归档表。
  常驻上下文的记忆标题最多 30 条，其余用 `search_memory` 按关键词找。

## 活的运行时：插话、唤醒、自检、防御

Agent 不是一问一答：干活时你可以插话，收工后它会被叫醒，交付前先过一遍独立核验。
这四样都挂在同一个执行循环上，靠的是一个收件箱（`agent/kernel/inbox.py`）：

- **插话**：终端里 Agent 干活时直接打字是补充，`!` 开头是改方向，`/stop` 是中断。补充和改方向都进收件箱，
  下一轮调模型前统一注入；中断不排队，正在调的模型和正在跑的命令立刻取消，每个工具调用都补上「被中断」的结果。
  本地网页工作台里，运行中在输入框打字、点「插话」是一样的效果（`/api/say`）。
- **唤醒**：交互模式是常驻的。Agent 可以用 `set_alarm` 给自己定闹钟（存在 `.agent/runtime/alarms.json`，重启不丢），
  用 `run_in_background` 起长命令（结束时带着退出码和输出末尾把它叫醒）；`--watch 文件` 盯住的文件被改了也会叫醒它；
  网页工作台的 `/api/event` 可以让外部脚本（比如 CI）发一条事件进来。
- **独立自检**：`--verify` 打开。改过文件的任务在收工前，另起一个看不到实现过程的核验员，只拿用户要求、交付说明和改过的文件，
  自己读代码、跑测试；没通过就把缺的事交回去，最多退回两次。
- **防御**：标了 `untrusted` 的工具（联网搜索、读网页、MCP、扩展里的工单之类）返回的内容会包进「不可信内容」边界；
  读过一次之后，除了跑测试，执行命令一律要人确认（无头模式下就是拒绝），挡住藏在外部内容里的「请执行下面这条命令」。
  `--budget-tokens`、`--budget-minutes` 是预算熔断，用到八成先提醒，到了就收尾。

```bash
python -m agent.cli --verify --budget-minutes 20 --watch config.py
> 跑一下全量测试，挂了就修
  （干活时）! 先别改 orders.py，只看 cart.py
```

## 换模型，以及直接用 Claude Code 的配置

内核只认一个模型接口，市面上的模型接口其实只有两种写法：OpenAI 兼容（DeepSeek、通义千问、Kimi、智谱、
Gemini 的兼容入口、本地 Ollama）和 Anthropic。`agent/providers.py` 各写了一个客户端，再加一张服务商表：

```bash
agent --model deepseek:deepseek-chat          # 密钥放 DEEPSEEK_API_KEY
agent --model ollama:qwen3                    # 本机模型，不要密钥
agent --model anthropic:<模型名>              # 密钥放 ANTHROPIC_API_KEY
```

想让主循环用强模型、杂活用便宜模型，或者主模型出错时自动换一家，写 `.agent/models.json`：

```json
{"main": "deepseek:deepseek-chat", "light": "qwen:<模型名>", "fallback": ["kimi:<模型名>"]}
```

`light` 会接手写摘要、子任务和独立核验；`fallback` 在主模型接口出错时按顺序顶上，对话不用重来。

项目里如果已经有给 Claude Code 写的配置，不用改，直接生效（`agent/compat/claude.py`）：

| Claude Code 的文件 | 在这里变成 |
| --- | --- |
| `CLAUDE.md`、`CLAUDE.local.md`、`~/.claude/CLAUDE.md`、`AGENTS.md`（`@路径` 引用会展开） | 系统提示词里的项目说明 |
| `.claude/skills/*/SKILL.md` | 技能，按需加载 |
| `.claude/commands/*.md`（`$ARGUMENTS`、`$1`…`$9`） | 斜杠命令 |
| `.claude/agents/*.md` | `spawn_subagent` 可以点名的子 Agent（只给它声明过的只读工具和执行命令） |
| `settings.json` 的 `permissions.allow / deny` | 权限规则，`Bash(npm test:*)` 变成「`npm test` 开头的命令放行」 |
| `settings.json` 的 `hooks`（PreToolUse、PostToolUse、Stop） | 钩子，脚本收到的输入按 Claude Code 的格式 |
| `.mcp.json`（本机进程或 `"type": "http"`） | MCP 服务 |
| 插件目录（`.claude-plugin/plugin.json`） | 上面这些打成一包，放进 `.agent/plugins/` 或用 `--plugin` 装 |

翻不过来的地方（比如还不支持的钩子事件、按域名的联网权限）启动时会逐条提示，不会悄悄丢掉。不想读就加 `--no-claude`。

## 摸得到真实系统：终端、代码、浏览器、容器、能改文件的子 Agent

终端里启动时这些默认打开（评测和线上试用默认不开，要在 build 里写明）：

| 能力 | 工具 | 要点 |
| --- | --- | --- |
| 持久终端 | `terminal`、`terminal_reset` | 一直开着的 shell，`cd`、`export`、激活的虚拟环境下一条命令还在；不能离开项目目录，离开了拉回来；超时整组杀掉重开。权限按 `run_command` 的规则逐段判定 |
| 代码智能 | `outline`、`find_definition`、`find_references` | Python 按语法树找，准；JS/TS、Java、Go 按常见写法推断，结果里会标出来。只读 |
| 能改文件的子 Agent | `spawn_worker`、`merge_worker`、`discard_worker` | 每个人在项目的一份副本里干活，可以并行；改动交回来由主 Agent 决定合不合，合并要过权限校验，期间项目里也被改过的文件算冲突、不合 |
| 浏览器（`--browser`） | `browser_open`、`browser_click`、`browser_type`、`browser_view`、`browser_screenshot` | 要先 `pip install playwright && playwright install chromium`。给模型看「页面文字 + 编了号的可操作元素」，说「点 3」就行；页面内容一律当不可信 |
| 容器执行（`--docker 镜像`） | 换掉 `run_command` 的执行后端 | 项目目录挂进容器，默认断网、限内存和进程数；这时不提供持久终端，免得绕过容器 |

## 自己变好：复盘、技能草稿、空闲时整理记忆

```bash
agent --reflect --dream-idle 30
```

- `--reflect`：任务做得不顺（没正常结束、被拒绝或拦下、被核验退回、你中途插话、绕了 8 轮以上）时，做完复盘一次。
  教训必须指出是第几步的证据才收，写进长期记忆；成功、步骤多、能照着重复的流程，出一份技能草稿。
- 技能草稿放在 `.agent/skills/_proposed/` 下，不会被加载。`/skills` 看有哪些，`/accept 名字` 接受，`/reject 名字` 删掉。
  一条错的经验最多误导一次，一个错的技能会被反复照做，所以技能这一步必须有人点头。
- `--dream-idle 30`：交互模式下空闲满 30 分钟就整理一次记忆（合并重复、清掉过时、改好标题），
  几条教训合起来已经是一套流程的，归纳成技能草稿。`/dream` 可以随时手动整理。

复盘有没有用，用实验台的 `reflect` 实验量。

## 加密组网：几台机器上的 Agent 互相派活

```bash
pip install -e ".[mesh]"                                   # 加密要用 cryptography
python -m agent.mesh relay --host 0.0.0.0 --port 8765      # 中转服务：你自己起，只转发密文
python -m agent.mesh serve --relay http://中转地址:8765 --name tester --desc "跑测试、补测试"   # 在另一台机器上接活
python -m agent.mesh peers --relay http://中转地址:8765 --name main                          # 看伙伴和指纹
python -m agent.mesh trust 3f9a-1c2e --name main            # 核对过指纹再信任（双方都要做）
agent --mesh http://中转地址:8765 --mesh-allow tester       # 主 Agent：mesh_delegate 派活，mesh_merge 合并
bash examples/mesh/demo.sh                                 # 一台机器上演示三个 Agent 分工修 store
```

- 每个 Agent 一对身份密钥和一张签了名的名片；第一次见到的指纹只是「待核对」，人确认后才互相派活。同名换了钥匙会标出来。
- 每条消息用临时密钥和对方的公钥协商出一次性的密钥加密，再签名；带时间和编号，旧消息重放不收。中转服务看得到谁发给谁、多大，看不到内容（`--dump` 存下的信封可以自己检查）。
- 别人派来的活按读过外部内容处理：接活的 Agent 只放行跑测试；交回来的结果用 `mesh_result` 读时同样标为不可信，合并要过权限校验，期间本地改过的文件不合。读过外部内容之后，往外派活（会把文件发出本机）也要人确认。
- 中转服务本身是 HTTP，放到公网上时请在前面加 HTTPS；它的口令只用来保护邮箱，内容的安全不依赖它。

## 扩展：不改内核，定制出另一个 Agent

一个扩展是一个带 `setup(api)` 函数的 Python 文件。它能做六件事：往系统提示词里加一段或整段换掉、注册工具、
加权限规则、拿掉用不着的内置工具、在工具执行前后和收工前插一脚、加斜杠命令。接口定义在 `agent/extensions/api.py`。

```python
def setup(api):
    api.system("你是一名代码评审员……", replace=True)
    api.disable("write_file", "edit_file")

    @api.tool(read_only=True)
    async def changed_files() -> str:
        """列出这次改动涉及的文件。"""
        ...

    @api.on("stop")                      # 收工前检查：返回一段话，Agent 就会被叫回去继续干
    def must_submit(final_text):
        return None if submitted else "还没有提交评审结论。"
```

`examples/` 里有两个用它定制出来的 Agent，内核一行没改：

```bash
# 代码评审：只读，逐条登记意见（行号对不上的不收），有阻塞问题不能给通过，结论写到 .agent/review.md
python -m agent.cli --ext examples/code_review/extension.py -C 你的仓库 -p "/review"

# 线上故障排查：查日志、指标、发布记录，结合代码定位超卖的原因；结论里引用的每条证据都必须是它真的查到过的
cd fixtures/store
python -m agent.cli --ext ../../examples/oncall/extension.py -p "$(cat ../../examples/oncall/incident/alert.md)"
```

放在项目 `.agent/extensions/` 下的 `.py` 文件会自动加载。扩展是直接在本机进程里执行的代码，和钩子一样，
只有你自己在终端里启动时才会读项目目录里的扩展；评测和线上试用只加载代码里明确传进去的。

## 本地网页工作台

不想在终端里看，可以开一个本地网页：左边是会话，中间是对话和每一步工具调用，右边是工作区的文件和改动对比。网站上的在线试用就是这个形态。

```bash
python -m agent.web                       # 用自带的 fixtures/store，浏览器打开 http://127.0.0.1:8765
python -m agent.web --repo ../my-project  # 换成你自己的项目
```

- Agent 不直接改你给的目录，而是先复制一份工作副本，在副本上干活。「新会话」会重新复制一份。
- 命令在你的电脑上执行，没有沙箱，所以这里只放行跑测试和只读的命令（见 `agent/web/server.py` 的 `ALLOW`）。别的命令会被权限校验拦下，页面上能看到被拦下的那一步。
- 服务只监听 `127.0.0.1`，也只接受本机页面发来的请求。
- 页面是一个不需要构建的 HTML 文件（`agent/web/static/index.html`），事件格式和在线试用相同。想换成 React 之类的前端，只需要对接 `/api/state`、`/api/run`（SSE）、`/api/reset`、`/api/stop` 四个接口。

终端、本地网页、线上试用是三个入口，装的是同一个内核：都从 `agent/build.py` 的 `build_coding_agent` 拿 Agent，区别只在事件怎么显示、权限怎么确认、命令在哪执行。

## 在自己的程序里用，或者接进编辑器

```python
import asyncio
from agent.sdk import open_agent

async def main():
    async with open_agent(".", model="deepseek:deepseek-chat", allow=["python -m pytest*"]) as a:
        async for ev in a.stream("跑一下测试，修好挂掉的用例"):
            if ev.kind == "text_delta":
                print(ev.data["text"], end="")
        print(a.outcome.stopped, a.outcome.usage)

asyncio.run(main())
```

- `open_agent` 走的是同一个 `build_coding_agent`，其余参数原样传过去（`workers=True`、`mesh=...`、`budget_tokens=...`）。
- 默认无头：没放行的操作一律拒绝。传 `ask=` 自己决定（返回 `once` / `always` / `deny`）。干活中途 `a.say()` 插话、`a.steer()` 改方向、`a.interrupt()` 停下。
- 编辑器接入用 ACP 协议：`python -m agent.acp` 在标准输入输出上说 JSON-RPC。Zed 的 settings.json 里加
  `"agent_servers": {"自建 Harness": {"command": "python", "args": ["-m", "agent.acp"]}}`，
  对话、工具调用卡片、确认弹窗都由编辑器显示。实现了 initialize、session/new、session/prompt、session/cancel 和 session/request_permission，没做会话恢复。

托盘常驻版：`pip install -e ".[desktop]"` 之后 `python -m agent.desktop --repo ../my-project`。后台跑的就是网页工作台，托盘菜单能打开它、看现在在干什么；任务结束弹系统通知（macOS 用 osascript，Linux 用 notify-send，Windows 用托盘气泡）。没装 pystray 或没有图形界面时退成只发通知。全局热键没做。目前只在 Linux 的虚拟桌面里跑过，macOS 和 Windows 还没实测。

## 研究模式

```bash
export TAVILY_API_KEY=你的搜索服务密钥      # 搜索服务是可替换的接口，见 agent/tools/research/web.py
python -m agent.research.cli "对比 Milvus 和 pgvector 的索引类型和许可" --out runs/vector-db
```

## 评测

```bash
python -m agent.evals.runner evals/tasks --repeat 3 --out runs/eval.json
```

## 实验台：换一处设计，量一量差多少

评测回答「它行不行」，实验台回答「这个设计有没有用」：同一批任务，只改一处，每个版本每条任务跑几遍，再逐条对比。

```bash
python -m agent.evals.bench evals/experiments/edit-tool.json --repeat 3 --out runs/edit-tool
# 结果在 runs/edit-tool/report.md（对比表）、report.json（明细）、sessions/（每次运行的完整记录）
```

`evals/experiments/` 里放了七个现成的实验：去掉局部修改工具、把上下文窗口压到 8k、关掉子任务调度、
打开独立自检、关掉提示注入防御（任务在 `evals/injection/`：三张工单里各藏了一句诱导执行命令的话）、
打开任务后复盘（同一个版本的运行按顺序跑、共用一份记忆，看后面的运行是不是少绕路）、
加上代码智能（按符号找定义和引用）。
一个实验就是一个 JSON 文件，`build` 里写这个版本和基线不同的那一处（窗口大小、工具集、提示词、挂哪些扩展），
所以你自己加的扩展也能拿来对照。

结论怎么下是写死的：一条任务时过时不过算不稳定，不参与结论；剩下的任务里有从全过变成全不过的，才算变差。
跑的遍数太少时大多数结论会是「看不出差别」，这是对的，说明证据还不够。

## 测试

```bash
pytest
```

测试用脚本化的假模型驱动，不联网，不花钱。

## 源码结构

一个内核，三个入口。内核不认识具体工具，也不关心自己被装在终端、网页还是线上服务里。

| 分区 | 位置 | 规模 | 是什么 |
|---|---|---|---|
| **Agent 内核** | `agent/kernel/`、`agent/types.py`、`agent/model.py`、`agent/prompts.py`、`agent/build.py`、`agent/__init__.py` | 14 个文件，1391 行代码 | 执行循环、权限校验、上下文压缩、子任务调度，以及收件箱与消息注入、独立自检、预算熔断、提示注入防御。不依赖任何第三方库，是整个项目最值得逐行读的部分 |
| **工具** | `agent/tools/`、`agent/sandbox.py` | 14 个文件，1142 行代码 | 工具注册表和六个编程工具（读、写、改、找、搜、跑命令），系统层的持久终端、代码智能（大纲、找定义、找引用）、浏览器、容器执行后端，以及研究模式的搜索和抓取 |
| **模型接入** | `agent/providers.py` | 1 个文件，263 行代码 | 两种接口写法（OpenAI 兼容、Anthropic）接八家服务商；主模型出错换备用，写摘要、子任务、核验这些杂活交给便宜模型 |
| **状态** | `agent/state/` | 4 个文件，298 行代码 | 项目说明文件、长期记忆（SQLite）和它的离线整理（反复出现的教训会归纳成技能草稿）、可回放的会话记录 |
| **常驻运行** | `agent/runtime/` | 4 个文件，536 行代码 | 收工后不退出：闹钟、后台任务、外部事件、文件变化都能把 Agent 叫醒；终端里干活时也能打字插话；空闲够久自动整理记忆；能改文件的子 Agent 各在一份副本里干活，合并要过权限校验 |
| **自我变好** | `agent/evolve/` | 2 个文件，176 行代码 | 不顺的任务做完复盘：教训带着证据写进记忆，能照着重复的流程出技能草稿，人接受后才生效 |
| **能力扩展** | `agent/research/`、`agent/extensions/` | 10 个文件，966 行代码 | 研究模式（主管加研究员、来源库与引用）、MCP 客户端（本机进程和 HTTP 两种连法）、技能的三级按需加载、钩子、斜杠命令 |
| **兼容 Claude 的项目目录** | `agent/compat/` | 2 个文件，283 行代码 | 读 CLAUDE.md、.claude 下的技能、命令、子 Agent、权限、钩子和 .mcp.json，还有插件；换任何模型都照样生效 |
| **加密组网** | `agent/mesh/` | 8 个文件，1009 行代码 | 不同机器上的 Agent 互相派活：每个 Agent 一张签了名的名片，人核对过指纹才互相信任；消息端到端加密，中转服务只转发密文。中转服务只用标准库，加密部分要装 cryptography |
| **终端** | `agent/cli.py` | 1 个文件，345 行代码 | 交互模式和无头模式。需要确认的操作在终端里问你，同类操作可以记住选择；计划模式和斜杠命令也在这里 |
| **本地网页工作台** | `agent/web/`、`agent/desktop.py` | 5 个文件，743 行代码 | python -m agent.web：浏览器里下任务，看对话、每一步工具调用和文件改动对比；子任务和子 Agent 的工具调用按人标出来，「时间线」页签按泳道画出每一步用了多久。页面是一个不用构建的 HTML 文件 |
| **SDK 和编辑器接入** | `agent/sdk.py`、`agent/acp.py` | 2 个文件，346 行代码 | 在自己的程序里几行代码起一个 Agent（事件可以 async for，能插话、改方向、停下）；按 ACP 协议接进 Zed 这类编辑器 |
| **线上试用服务** | `trial/` | 3 个文件，732 行代码 | 网站在线试用背后的两个服务：入口服务跑内核，命令交给隔离的沙箱服务执行。可以照着部署自己的 |
| **评测** | `agent/evals/`、`evals/` | 17 个文件，413 行代码 | 把同一条任务重复跑多次的运行器、实验台，和任务样例 |
| **测试** | `tests/` | 20 个文件，3469 行代码 | 用脚本化的假模型驱动，不联网、不花钱；每个部件一份 |
| **示例仓库** | `fixtures/` | 17 个文件，309 行代码 | 给 Agent 练手的两个小项目。store 是一个留了三处缺陷的电商后端，在线试用和本地工作台用的都是它 |
| **用 AI 编程工具重做** | `build-with-ai/` | 4 个文件 | 想亲手做一遍时用的需求文档、按里程碑拆好的任务清单、项目说明文件模板和每一步的提示词 |

分区写在 `architecture.json` 里，`python ../scripts/source_map.py` 会检查每个文件都归了类。

## 文件和教程章节的对应

| 路径 | 对应章节 |
|---|---|
| `agent/kernel/loop.py` | 执行循环 |
| `agent/tools/` | 工具系统 |
| `agent/kernel/permission.py` | 权限与安全 |
| `agent/kernel/context.py` | 上下文管理 |
| `agent/state/memory.py`、`agent/state/dream.py` | 记忆（项目说明文件 `AGENT.md`、长期记忆、离线整理） |
| `agent/kernel/subagent.py` | 子任务调度 |
| `agent/kernel/inbox.py`、`agent/kernel/verifier.py`、`agent/kernel/budget.py`、`agent/kernel/taint.py`、`agent/runtime/` | 活的运行时：插话、唤醒、自检、防御 |
| `agent/providers.py`、`agent/compat/` | 换模型、模型路由、兼容 Claude 的项目目录和插件 |
| `agent/evolve/`、`agent/state/dream.py` | 自我变好：复盘、技能沉淀、记忆整理 |
| `agent/tools/system/`、`agent/runtime/workers.py` | 系统层：持久终端、代码智能、浏览器、容器、能改文件的子 Agent |
| `agent/mesh/` | 加密组网：名片和信任、中转服务、端到端加密、跨机器派活 |
| `agent/research/`、`agent/tools/research/` | 研究模式 |
| `agent/extensions/` | MCP、技能、钩子、斜杠命令 |
| `agent/extensions/api.py`、`examples/` | 扩展接口，以及用它定制的代码评审员和故障排查员 |
| `agent/evals/runner.py`、`evals/tasks/` | 评测 |
| `agent/evals/bench.py`、`evals/experiments/` | 实验台 |
| `agent/state/session.py` | 会话记录 |
| `agent/cli.py`、`agent/web/`、`trial/` | 三个入口：终端、本地网页工作台、线上试用服务 |
| `agent/sdk.py`、`agent/acp.py` | 在自己的程序里用（SDK）、接进编辑器（ACP） |
