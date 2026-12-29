# 小红书人工喜好与候选选题

沿用私有日稿管理员接口 `/xhs-drafts/command` 与 `/xhs-drafts/detail`，不新增表、授权、OSS、发布链路。现有同槽 CAS `revision` 和完整 JSON 快照保证评价或候选写入只追加、不会覆盖原稿。候选挂到已有流量第 1 篇；当天没有流量稿时选择实际历史流量批次，不造空稿。管理员可以在同页导入 1–12 条已核实的 JSON 候选，不自动生成图片或发帖。

- `feedback`: { day, channel, slot, revision, action, taste }。taste 只接受 good / bad / null（撤销）。不喜欢时可选填 reason（≤300 字，空值允许），喜好与撤销不带理由；修改理由会追加版本。当前内容指纹覆盖标题、正文、标签、计划张数、实际图片顺序及摘要；改内容或配图后旧评价不作为当前评价。重复当前评价不增加版本。历史审计保留。
- `setTopics`: { day, channel:'traffic', slot:1, revision, action, topics }。topics 为 1–12 条 { title, conflict, url, observedAt, heat, supportingUrl? }，候选标题允许 80 字，成稿标题仍按原 20 字规则。URL 只允许现有牛客公开原帖规范；辅证明确为独立来源，不能把多场补成同一场。观察时间保留日期或含时区的原时间，历史指标不当今日热度。服务端生成内容标识，拒绝重复项和不合法值；已有评价的候选不能修改证据，新角度是新 fingerprint；未评的同一候选允许更新观察证据；每批最多 12 条，不删除原评价。
- `topicFeedback`: { day, channel:'traffic', slot:1, revision, action, topicId, taste }。同样三态，只能评已有候选。
- 评价不是人工核对、发布或真实传播效果。所有写入保留 `reviewed`、`publishedAt`、来源、图文和计划；既有短时 writer 仍禁止上述三种操作和跨日访问。普通或访客账号仍被原 guard 拒绝。

管理员详情返回当前 `tasteFeedback` 和 `topicCandidates`；未评或撤销为 null。非空评价含 taste、fingerprint、at、脱敏 actor。history 中仅评价事件返回 tasteTarget、taste、tasteFingerprint、topicId（候选事件）、tasteReason（不喜欢时的私有理由）；撤销事件 taste 为 null。后续运营 Skill 只能从当前有效人工评价提取匿名 good/bad case，按 scope、fingerprint、at 去重；保留观察来源和条件，不以赞/踩推断平台曝光或成交，不自动调权或自动发布。源资料、原始反馈及用户身份不写入公开文章或 Skill 仓。
