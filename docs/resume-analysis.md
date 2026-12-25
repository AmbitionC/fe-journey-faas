# 简历分析服务

给求职者本人修改材料。没有招聘决策、公开分享、后台全文查询或支付入口。新路由只在 FC 的 `server.js` 生效，部署前默认关闭。提交代码、发布函数、开放入口和生产迁移是四个独立步骤。

## 请求与权限

| 路径 | 行为 |
| --- | --- |
| `POST /api/resume/analyses` | 需要会话和本人确认。提交 `requestId`（新 UUID v4）、`consent`（`self-2026-12-25`）和 `document`。相同内容复用原报告。 |
| `GET /api/resume/analyses` | 本人未过期记录的时间、ID、状态、错误码和是否接受新分析。列表无报告正文。 |
| `GET /api/resume/analyses/:id` | 每次读取重新核实本人和会员，与创建时共享同一投影逻辑。分析中返回 202。 |
| `DELETE /api/resume/analyses/:id` | 本人删除，无须会员。立即清空两份密文及内容摘要，同实例尝试中止模型，迟到响应不能写回。 |

只接收 JSON，最多 64 KiB。`input.ts` 是字段白名单。浏览器提交的段落只含顺序编号、可空的 PDF 页号和脱敏文本。最多 180 段、每段 500 字、总计 1 万字。页数上限 6，DOCX 页数必须为空。服务端核对页面行数、段落位置、小字计数、类型和常见个人信息。客户端指标来自用户设备，无法证明原件真实性。拒收文件、额外身份字段、完整路径、宏、URL、未经处理的个人字段和 HTML。无 OCR 或后台文件暂存。

`token` 或 Bearer 必须能从站点 Redis 取到身份，遵守 30 天绝对寿命。身份只取 Redis 内的 userId。请求的权限字段、客户端展示状态和管理员身份均不能代查。账号标识在报告库中使用带密钥的 HMAC。每次详情读取使用既有 `EntitlementService.isMember`（站点限免、会员权益记录、有效 Skill 会员）与有效的旧会员日期列。权益故障时回到免费预览。公开站点跨域来源限 Agent Journey 主站，预览域名不得连接生产报告服务。

## 模型、评分与证据

[官方 12 月 14 日公告](https://api-docs.deepseek.com/zh-cn/news/news261214/)与[模型和定价](https://api-docs.deepseek.com/quick_start/pricing/)在 2026-12-25 列明 `deepseek-flash` 路由到 V4.1-Flash-1214。旧 Flash 和 vision-exp 入口仍兼容。共享的 `DEEPSEEK_FLASH` 已正确，其他产品的模型配置、接口行为和超时保持原状。官方别名会随时间变化。第三方网关的同名模型、只有别名的响应或指纹均无法单独证明具体发布日期。

独立 `client.ts` 固定调用 `https://api.deepseek.com/chat/completions`，禁重定向、工具、流式及思考，JSON 模式，输出上限 1600 token，12 秒中止，零自动重试。详见[官方 JSON 模式](https://api-docs.deepseek.com/zh-cn/guides/json_mode/)与[思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)。空白、截断、非预期模型、工具、自由文本、伪造编号、分值越界均拒绝。调用不会进 `AiProxyService.completeWith`、通用 AI 历史或正文日志。输入输出和上游异常均不进入应用日志。独立 TypeORM 连接池最多 3 个连接，关闭 SQL 日志、自动同步和自动迁移。

版本化角色、三个评分标准、示例、JSON Schema 和校验器在 `src/service/resume/prompt/index.ts`。模型只选分数、问题类别、原文证据与追问方向。服务端按 25% 信息取舍、50% 项目、25% 排版表述加权后四舍五入。缺项目显示未评与已评满分 50。年龄、籍贯等只保留字段类型及位置，不进入模型，不影响权重。模型评分存在波动，回读同一报告使用存档分数。

- `.1` 建立闭合结构和证据编号。`.2` 增加分组、距离约束和待核实项。
- `.3` 保留限定词，校验策略证据和同项目相邻引用。`.4` 仅精简冗长开场、优先互不重复的免费证据，DOCX 只评可见文字与段落组织。`resume-2026-12-25.5` 限制可疑指令引用，禁止跨分栏、页面或表格拼接项目事实。`expression-1` 为评分规则，`schema_version=1` 为报告结构。调整证据语义、评分或提示词须升版并重跑合成回归。
- 免费投影只含总分与覆盖、三项评分和理由、版面证据、冗余字段类型、两条原文修改示例及剩余数量。会员投影还包含其余可评项、最多三个项目的 STAR/CAR 拆解、追问与清单。只有取舍证据才显示可选 SWOT。未知的行动、结果保持未知。引用属于自动选择，用户须核对关联和原意。
- 用户同意前不能提交。请按[开放平台隐私政策](https://cdn.deepseek.com/policies/zh-CN/deepseek-open-platform-privacy-policy.html)第六、七章核对协议。不得提供敏感信息、身份证或凭证。无另行书面约定时，平台可能将加密、去标识化后的输入输出用于开发、训练、评估和改进。不得承诺供应商零留存或无训练。

## 原子性、故障与删除

`resume_analysis_budget` 按 owner 和全局行短事务串行预占。`resume_analysis_report` 主键绑定 owner 与请求 ID，同一 owner 的内容 HMAC 另有唯一约束。新请求在短事务取得实例名额并写入 running。每人同时最多一个分析，单实例最多两个。每分钟每人 60 次，删除另设独立窗口。北京自然日成功额度与失败尝试分开，最多再允许 3 次失败尝试，限额耗尽仍能查看或删除已保存内容。

外部分析期间不占数据库事务。写回在短事务内检查 owner、ID、running 和 24 秒租期，成功才消耗成功额度。写回前后提交状态不确定时先查原 ID，未确认则显示 uncertain，禁止自动重放付费请求。超时或格式失败保留标准化错误，用户手动重试才创建新 ID。同一 ID 返回原状态。完成或失败记录保存 30 天。到期即不能读，列表请求分批清除到期记录和不活跃额度行。手动删除仅保留一天无内容占位，删除不返还次数。上线前需在既有受控运维机制落实 `scripts/maintenance/resume-expired.sql` 的低流量兜底、监控及备份到期安排。每批只清理至多 200 个过期报告和 100 个不活跃额度行，可根据返回数量分批重跑。没有自动创建任务。在运维启用前，列表无访问期间可能延迟物理清理。

完整和免费报告分别使用 AES-256-GCM 加密，绑定 owner、ID、密钥版本、投影。查询只选所需密文列。密文含脱敏短引文，不存原文件、提交全文、文件名、裸哈希或模型原始返回。保留别名、实际返回模型、可用指纹、版本、用量、时长和错误码用于成本及可靠性核对。密钥也派生 owner 与去重标识，直接更换会造成历史不可读和额度重置。轮换必须先做受控迁移与历史解密验证。

## 验证

Node 22。只在全新的隔离 MySQL 8 测试库 `resume_synthetic` 和独立 Redis 7 上运行集成测试。目录中必须有 `test.sock` 和 `redis.sock` 两个私有 Unix socket。测试会清空该测试库的合成表并演练 up/down/up。未设置目录时只运行纯单测。CI 使用作业内的临时服务和独立库。

```sh
npm run build
NODE_ENV=unittest RESUME_TEST_SOCKETS="$ISOLATED_SOCKET_DIR" \
  node --no-experimental-strip-types node_modules/mocha/bin/mocha.js \
  --no-config --no-package --require ts-node/register 'test/resume/*.test.ts'
node scripts/resume-smoke.cjs
```

最后一条默认零调用。只有经过授权的进程已注入官方凭据且明确加 `--send-synthetic` 才会发一次代码内固定的虚构示例。无真实用户、文件输入或数据库写入。仅打印模型、可否证明版本、用量、时长、结构计数和标准错误码。按实际用量与当期官方命中/未命中、时段价格记账，测试桩不计模型用量。

## 发布前置与回退

| 配置 | 作用 |
| --- | --- |
| `RESUME_MODE` | 空值关闭。`read` 仅历史及删除。`write` 且存在官方凭据才可新增。配置变更须更新正在服务的 FC 实例。 |
| `RESUME_REPORT_KEY` | 专属 32 字节随机密钥的标准 Base64，受控注入，版本 1。未配置拒绝访问。 |
| `RESUME_DEEPSEEK_API_KEY` | 优先使用模块专属官方凭据。缺省时仅在共享 provider 为官方 deepseek 且没有网关覆盖时复用既有 `LLM_API_KEY`。 |
| `RESUME_FREE_DAILY`、`RESUME_MEMBER_DAILY` | 首发保护默认 2 和 10，上界 5 和 20。开放前确认配额和预算。 |
| `RESUME_MAX_ATTEMPTS` | 跨实例每日最多尝试次数，默认 500，上限 5000。 |

1. 先在隔离预发布环境复核真实 FC 路由、日志采集与网关不记录 body、鉴权和数据库参数，核实供应商协议、加密密钥恢复、备份保留、预算告警和同一 ID 的免费 / 会员切换。核对现网实际配置、运行版本、峰值连接数和超时。共享源码超时 120 秒、4096 MB、并发 100 均保持原样。
2. 生产 DB 与共享 FC 各自需明确批准。核准目标库、备份与回滚点、DDL 权限及两个新表均不存在后，单次执行 `scripts/migrations/resume/up.sql`。MySQL DDL 会单独提交，部分失败先核查建表结果。既有表零 DDL。运行时仅需会员数据读取和新表读写权限。
3. 合入 master 会触发当前共享发布，包括 Web、运行器、判题、项目试用和定时函数等。`[journey-only]` 仅跳过投资调度器，不能当作仅 Web 发布。审批应明确限定构建、目标函数、上一版本与回滚流量、变更窗口和负责人。先只读验证，再按批准范围开放写入并启用前端。草稿 PR 保持未合并。
4. 回退优先将写入切至 `read`，保持用户查看和删除，停用新增入口。若共享接口受影响，回切到上一已验证的函数版本，保留密钥和新表，检查既有 AI、会员、算法及其它产品。`scripts/migrations/resume/down.sql` 会删除本模块两张表，仅在核实没有需保留报告、关闭写入、备份可恢复并单独获批后执行。无真实付款步骤。
