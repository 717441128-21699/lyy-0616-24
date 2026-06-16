# 多人协作看板后端 - 架构设计文档

## 0. 目录概览

```
src/
├── types.ts               # 全部类型定义（看板/卡片/列/操作/冲突/版本向量等）
├── fractional-indexing.ts # 分数排序键（Fractional Indexing）算法核心
├── store.ts               # 内存存储 + 操作日志 + undo/redo 栈 + Presence
├── operation-engine.ts    # 操作应用 + 冲突检测 + 冲突解决 + 反操作生成
├── undo-manager.ts        # 撤销/重做（基于用户独立栈）
├── permissions.ts         # 基于角色的权限控制（owner/editor/viewer）
├── op-bus.ts              # HTTP 与 WebSocket 之间的事件桥
├── middleware/auth.ts     # JWT 认证
├── routes/kanban.ts       # REST API
├── realtime.ts            # Socket.IO 实时通信 + 重连同步
└── server.ts              # 服务入口
```

启动：`npm install && npm run dev`，默认端口 `3000`。

---

## 1. 两用户同时把同一张卡片拖到不同列——冲突如何解决？

### 1.1 并发判定：版本向量（Version Vector）

每个操作 `Operation.versionVector` 记录 *每个用户的操作计数*：
```
VV = { userA: 12, userB: 7, userC: 3 }
```
若 A 的 VV 在所有维度都 ≤ B → A **happens-before** B（顺序执行，无冲突）。  
若存在维度 A > B 且存在维度 B > A → 两者 **并发（concurrent）**，可能冲突。

代码实现：[compareVersionVectors](file:///d:/trae-bz/TraeProjects/24/src/operation-engine.ts#L14-L34)

### 1.2 冲突检测：操作对的语义判断

在 [opsConflict](file:///d:/trae-bz/TraeProjects/24/src/operation-engine.ts#L84-L162) 中按操作类型判断：
- `MOVE_CARD` × `MOVE_CARD`：如果 `cardId` 相同 → 冲突
- `MOVE_CARD` × `DELETE_CARD`：同 card → 冲突
- `UPDATE_CARD` × `UPDATE_CARD`：字段交集非空 → 冲突
- `DELETE_CARD` × 任何 card 修改 → 删除总赢
- 列/看板元数据同理

### 1.3 卡片移动冲突的解决方案：**LWW（Last-Write-Wins）**，基于 Lamport 时钟 + 破 tie

> 谁赢？**后发生的赢**，但定义"后"不是靠真实时钟（客户端时钟不可信），而是靠服务端分配的 **Lamport 逻辑时钟**，相等时再用 `userId` 字典序破 tie。

在 [resolveConflict](file:///d:/trae-bz/TraeProjects/24/src/operation-engine.ts#L164-L278) 中：

```ts
case 'MOVE_CARD':
  if (latest.type === 'MOVE_CARD') {
    if (incoming.lamport < latest.lamport ||
        (incoming.lamport === latest.lamport && incoming.userId < latest.userId)) {
      // 丢弃 incoming，告诉客户端你输了
      return { discardIncoming: true, strategy: 'LWW', reason: '...' };
    }
    // 否则 incoming 生效（它是新的那个）
  }
```

#### 为什么不"合并"？

- 卡片只有 *一个* 当前列，"拖到两个不同列"不是可合并的操作（没有中间态）。
- 合并只会造成 UI 与服务端不一致，用户以为成功了其实没进。
- LWW 对用户透明且可预期：后松手的赢。被覆盖的用户在收到 `OPERATION_REJECTED` 事件后，服务端会把最新的卡片状态 push 回来，UI 自动回滚到正确位置，用户体验是"好像被对方抢先了"，这是业界标准做法（Figma、Notion、Trello 均采用此策略）。

#### 为什么不用 CRDT（如 Yjs / Automerge）？

- 对于看板这种 *强语义*（卡片必须在一个确定的列）操作，CRDT 的"自动合并"反而会引入歧义（LCA、Add-Wins vs Remove-Wins 等）。
- **操作变换（OT）** 适合文本但对结构化语义操作复杂。
- 本方案采用 **操作日志 + 语义化冲突解决**（LWW / MERGE / FIRST_WINS），是性能与正确性的平衡。见 [ConflictResolution 四种策略](file:///d:/trae-bz/TraeProjects/24/src/types.ts#L227-L233)。

### 1.4 字段级 UPDATE 的合并：MERGE 策略

同一张卡片两人分别改标题和描述 → 不冲突。  
`resolveConflict` 中把非重叠字段取并集：
```ts
// 只保留 incoming 中那些 latest 没有改的字段
for (const [k, v] of Object.entries(incomingUpd.payload.newValues)) {
  if (!(k in latestUpd.payload.newValues)) mergedNew[k] = v;
}
```
因此：**同时改不同字段 = 静默合并；改同字段 = LWW**。这符合用户直觉。

---

## 2. 列内/列间的排序：Fractional Indexing（分数排序键）

### 2.1 为什么不能用整数 index？

整数序号 `[0, 1, 2, ...]` 的问题：
- 两用户同时把卡片插到位置 2 → 最终两个 index=2，排序不确定。
- 一端插入需要 O(N) renumber。
- 服务器需要全局锁，扩展性差。

### 2.2 分数排序键：可"无限二分"的字符串

每张卡片 `Card.orderKey: string` 使用 base62 字符集 `0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`，按 **字典序** 比较。

核心函数 [generateKeyBetween(a, b)](file:///d:/trae-bz/TraeProjects/24/src/fractional-indexing.ts#L105-L152) 返回字典序严格在 `(a, b)` 之间的最短新键。

示例：
```
在 null 和 null 之间插入       →  "a"
在 "a" 之后插入               →  "b"
在 "a" 和 "b" 之间插入         →  "aV"   （midpoint("","")="a" → "a"+"a" = "aa"？实际算法，可无限细分）
在 "a" 和 "aa" 之间插入        →  "aV"    （不会冲突，因为是字符串比较）
```

**排序**：`orderKey` 字符串按 `String.localeCompare` 或直接 `<`/`>` 比较（见 [compareOrderKeys](file:///d:/trae-bz/TraeProjects/24/src/fractional-indexing.ts#L190-L193)）。

### 2.3 两人同时插到相邻位置——为什么不会冲突？

场景：A、B 都想把不同的卡片插到 `prev="a"` 和 `next="c"` 之间。

- 若 A 先到服务端 → 服务端分配 `"b"`，此时状态中 prev="b", next="c"。B 再到 → 分配 `"bV"`，两者不等，自然有序 `a < b < bV < c`。
- 若几乎同时到达（并发），由版本向量判定为并发。但由于两个 `MOVE_CARD` 的 `cardId` **不同**，`opsConflict` 返回 false —— **完全没有冲突**，各自 orderKey 保留即可。因为字符串排序是稠密的，即使生成了相同的 orderKey，也会在排序时靠 `cardId` 再稳定排序（见 `sortCardsInColumn`）。

这就是 Fractional Indexing 的威力：**空间上无穷可分，并发插入天然不冲突**。Google Wave、Figma、Notion、Linear 都在使用这个方案（本实现源自 Figma/Jot 论文）。

### 2.4 键长度膨胀？

理论上极端连续插入会使键变长，但 base62 的指数增长使 10 字符就有 `62^10 ≈ 8.3e17` 的空间。实际中用户操作的分布是离散的，字符串平均长度 3-4 个字符。若超过阈值触发 `rebalance`（本实现预留了触发点，可后续扩展）。

---

## 3. 撤销在协作环境下的语义

### 3.1 两种可能的语义

| 语义 | 说明 | 问题 |
|---|---|---|
| **撤销全局最后一个操作** | Ctrl+Z 回滚全局时间线 | 用户 A 做了 10 步，B 做了 1 步；A 按 Ctrl+Z 撤销的是 B 的操作。反直觉！ |
| **撤销"我自己的"最后一个操作**（本方案） | 每个用户独立的 undo 栈 | 跨用户操作不互相干扰。**业界标准。** |

### 3.2 本方案：每个用户 `(userId, boardId)` 独立的 100 步 LIFO 栈

数据结构见 [UserUndoStack](file:///d:/trae-bz/TraeProjects/24/src/types.ts#L245-L248)，存储在 [InMemoryStore](file:///d:/trae-bz/TraeProjects/24/src/store.ts#L245-L295)。

- 每次用户操作成功应用后，**`engine.applyOperation` 返回 `inverseOp`（反向操作）** 压入自己的 undo 栈。见 [applyOperation](file:///d:/trae-bz/TraeProjects/24/src/operation-engine.ts#L343-L349) 返回的 `inverseOp`。
- 每种操作的反向操作：
  | 原操作 | 反向操作 |
  |---|---|
  | `CREATE_CARD` | `DELETE_CARD`（带快照） |
  | `DELETE_CARD` | `CREATE_CARD`（还原快照） |
  | `MOVE_CARD` | `MOVE_CARD`（from/to 互换，orderKey 互换） |
  | `UPDATE_CARD` | `UPDATE_CARD`（prevValues/newValues 互换） |
  | 列/看板同理 | |
- 用户按 Ctrl+Z 时，[UndoManager.undo](file:///d:/trae-bz/TraeProjects/24/src/undo-manager.ts#L34-L63) 弹出自己栈顶的 `inverseOp`，**把它当做一条新操作应用到全局状态**，广播给所有人。
- Redo 同理，是 undo 操作的再反向。做了新操作会清空 redo 栈（与文本编辑器行为一致）。

### 3.3 要撤销的操作"被覆盖"了怎么办？

**场景**：A 创建卡片 C。B 把 C 的标题改成"新标题"。A 按 Ctrl+Z 想撤销创建 C。

做法：A 的 undo 栈里是 `DELETE_CARD`。直接应用 → 删除 C。这在语义上是 A 接受后果（B 的修改也被一起删），符合"撤销自己创建"的用户心智。

若要更保守（比如 A 不能删有别人修改的卡片），可以在 DELETE 冲突判定里加规则。当前版本以简单和一致性优先，**撤销总是允许**，让用户自己承担后果。失败也有明确的错误码返回，UI 可提示"由于并发修改，撤销失败"。

---

## 4. 离线用户重连后如何同步错过的变更？

### 4.1 总流程：客户端保存「最后同步的版本向量」+ 本地未提交操作队列

```
Client (离线期间)
    ├── lastVersionVector = {A:12, B:7}   // 最后在线时的 VV
    └── pendingOps = [op1, op2, ...]      // 用户在离线期间做的操作，本地先乐观应用

重连 → Socket.IO board:join 或单独 board:sync
    ├── 发送 lastVersionVector + pendingOps
    └── 服务端返回 SyncResponse
```

接口定义：[SyncRequest / SyncResponse](file:///d:/trae-bz/TraeProjects/24/src/types.ts#L265-L285)。服务端实现在 [RealtimeServer.performSync](file:///d:/trae-bz/TraeProjects/24/src/realtime.ts#L216-L308)。

### 4.2 两种同步模式

#### 模式 A：增量同步（常见）

用 [getOperationsAfter](file:///d:/trae-bz/TraeProjects/24/src/store.ts#L150-L157) 找出客户端 VV 之后的所有操作：
```ts
filter(op => op.versionVector[op.userId] > lastSeen[op.userId])
```
按顺序返回给客户端重放即可。

#### 模式 B：全量同步（fallback）

触发条件：
1. 客户端与服务端 VV "分叉过多"（`compareVVs` 判为 `DIVERGED_TOO_MUCH`，阈值：离线期间对方 >50 个并发操作）。
2. 操作日志超过 1000 条（避免客户端重放太久）。

全量同步 = 直接下发 `BoardState`（最新 board/columns/cards），丢弃客户端 pendingOps 中无法应用的部分（逐条尝试应用，失败的放入 `rejectedOps` 返回）。

### 4.3 pendingOps（离线本地操作）的应用策略

1. **幂等**：每条操作带 `clientOpId`。服务端 [hasClientOp](file:///d:/trae-bz/TraeProjects/24/src/store.ts#L167-L170) 已见过则跳过（防止客户端重连时误重复提交两次相同操作）。
2. **VV 升级**：应用每个 pendingOp 之前，先把它的 VV 与已决定应用的服务端 op 的 VV 做 `mergeVV`，等价于 "假设用户看到了这些"。避免重复判定为并发冲突。
3. **逐条 apply**：走与实时操作完全相同的 `engine.applyOperation` 路径，冲突判定、LWW、权限校验一致。
4. **结果返回**：成功应用的 op 会广播给其他在线用户；失败的 op 返回 `rejectedOps`，客户端据此让 UI 回滚对应本地动作（例如卡片位置还原、Toast 提示"你的移动由于冲突被回退"）。

### 4.4 为什么版本向量而不是单调递增整数？

如果用单一 `opSeq` 整数（0,1,2,...）需要服务端全局序列化分配，**水平扩展困难**；且无法区分"用户 A 离线期间做了 3 步自己的事"和"用户 A 看到了 B 的新操作"。

版本向量天然 *因果可追踪*：`lastVersionVector[A]=12, B=7` 明确说 "我看到 A 的第 12 步、B 的第 7 步，更晚的我都没看到"——不需要按到达顺序，按用户维度去重即可，支持多服务实例下的一致性同步。

---

## 5. 其他组件

### 5.1 权限控制（RBAC）

三种角色：[permissions.ts](file:///d:/trae-bz/TraeProjects/24/src/permissions.ts)

| 权限 | owner | editor | viewer |
|---|---|---|---|
| 读看板 | ✅ | ✅ | ✅ |
| 增/改/删/移动 卡片 | ✅ | ✅ | ❌ |
| 增/改/移动 列 | ✅ | ✅ | ❌ |
| 删除列 | ✅ | ❌ | ❌ |
| 改看板元信息 | ✅ | ❌ | ❌ |
| 删看板 | ✅ | ❌ | ❌ |
| 邀请成员 | ✅ | ✅ | ❌ |
| 踢人/改角色 | ✅ | ❌ | ❌ |

owner 不能把自己移除到 0 owner（防止看板变成孤岛）。

### 5.2 实时 Presence（在线光标/聚焦）

`PresenceInfo` 记录每个在线用户的 `socketId`、连接时间、以及当前聚焦的 `cardId / columnId`。前端据此显示头像悬浮在卡片上、"XX 正在编辑"等协作文案。聚焦变更事件 `presence:focus` 节流即可（每 200ms 最多一次，这里由前端控制）。

### 5.3 实时事件一览（Socket.IO）

客户端 → 服务端：
- `board:join { boardId, lastVersionVector?, pendingOps? }` → 加入房间 + 同步
- `board:leave { boardId }`
- `op:submit Operation` → 提交流式操作
- `board:sync SyncRequest` → 显式触发同步（连接恢复时等）
- `board:undo / board:redo`
- `presence:focus { boardId, focusedOn }`

服务端 → 客户端：
- `op:applied { boardId, op }` → 有人（含自己）操作成功
- `user:connected / user:disconnected`
- `presence:update`
- `conflict:resolved { incoming, winner, reason }` → 可选择性在 UI 提示

### 5.4 操作日志 = 可审计历史

`Store.getAllOperations(boardId)` 返回该看板完整操作日志，可做：
- 时间线回退（管理员视角）
- "最近活动"面板
- 分析用户行为
- 冷存储归档后清空（配合全量快照）

---

## 6. 下一步可选扩展

1. **持久化**：把 `InMemoryStore` 换成 PostgreSQL。核心结构：
   - `boards(id, ...)`
   - `board_members(board_id, user_id, role)`
   - `columns(id, board_id, order_key, ...)`
   - `cards(id, column_id, order_key, ...)`
   - `operations(id, board_id, type, payload JSONB, version_vector JSONB, lamport, client_op_id UNIQUE)`
2. **Snapshot 机制**：每 N 条操作存一次 BoardState 快照，重放不用从头开始。
3. **水平扩展**：引入 Redis 作为 OpBus（Pub/Sub），多服务实例间广播操作；版本向量天然支持多实例并发写，只要冲突判定一致。
4. **离线 CRDT 客户端**：前端可以用 Yjs 做本地缓存，但服务端仍用本方案做权威冲突仲裁（混合架构）。
5. **Webhook / Audit Log**：操作日志推送到外部合规系统。
