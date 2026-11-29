# pi-wakeguard

Pi 的模型接口看门狗扩展。接口不可达时它把 PVP 的下一次重试**停泊**（park），用不带凭据的 GET 按固定节律探测；接口一恢复就只放行一次原生重试，随后回到休眠并继续保留监听。**默认关闭**。

与 [pi-unlimited-pvp](https://github.com/Xeltra233/pi-unlimited-pvp) 通过一个同步事件总线频道配合；未安装 PVP 时也能独立工作（只观测失败并探测，不阻塞回合）。

- 包名：`pi-wakeguard`（版本 `0.1.2`），`type: module`，扩展入口 `./src/index.ts`
- 宿主：`@earendil-works/pi-coding-agent`（开发依赖 1.7.0；`peerDependencies` 为 `*`）；Pi 1.7.0 要求 Node.js >=22.19.0
- 许可：MIT

---

## 加载即静默

扩展加载后状态为 `off`：

- 不建 timer，不发任何探测流量；
- 不接管 PVP 的重试（事件总线频道上不写入 `wait`），PVP 按原逻辑运行；
- 直接输入 **`/wakeguard`** 就是模式切换：`off` → `on`（**立即探测一次**），启用中 → `off`（拆 gate、回到静默）；也可以显式写 `/wakeguard on` / `/wakeguard off`。

---

## 三种状态

| 状态 | 含义 |
| :--- | :--- |
| `off` | 默认态，完全静默。加载后的初值；`/wakeguard` 切换关闭；`/wakeguard off` 之后；`session_shutdown` / `dispose` 之后 |
| `sleeping` | 已启用但无 timer、无停泊请求，监听仍在 |
| `probing` | 已启用且持有 gate：可能是在途探测，**也包括两次探测之间按 interval 等待的时段**；按 interval 链式排下一次 |

进入 `sleeping` 的路径：

- 开启时拿不到探针 URL（例如还没选模型、也没设 `/wakeguard url`）；
- 探测判定 `reachable`，恢复后清 timer 并把所有停泊请求 `resolve(true)` 一次；
- 一次成功回合（`turn_end` 且 `stopReason` 非 `error`/`aborted`）；
- 取消类事件（用户 abort、模型切换、会切换/分叉）取消 gate 后停在 `sleeping`，不自动复活。

进入 `probing` 的路径：`/wakeguard` 切换开启或 `/wakeguard on`（立即探测一次）；失败被判定为 outage 或 unknown 后。

回到 `off` 的路径：`/wakeguard` 切换关闭或 `/wakeguard off`（停泊请求各自 `resolve(false)`、中止在途探测、清 timer 与状态栏）；`session_shutdown`。

同一会话中接口再次故障会开新的 gate 重新接管。

---

## 安装

> `pi-wakeguard` **尚未发布到 npm**，没有可安装的 npm 包。当前可靠方式是本地路径加载，其次是仓库公开后的 Git 源。

### 方式 1：单次会话加载（最可靠，不写配置）

```bash
pi -e /path/to/pi-wakeGuard
```

已在项目根目录时：

```bash
pi -e .
```

`--extension, -e <path>` 只把该目录当扩展加载（可重复传入），不写 settings、不需要网络。

### 方式 2：安装到配置

```bash
# 用户级（写入 ~/.pi/agent/settings.json）
pi install /path/to/pi-wakeGuard

# 仅当前项目（-l 即 --local，写入 .pi/settings.json）
pi install -l /path/to/pi-wakeGuard
```

**项目级安装（`-l`）要处理项目信任**：写入 `.pi/settings.json` 只是登记，项目文件未被授权时 Pi 不会载入这些扩展——会话里只有内置命令，`/wakeguard`、`/pvp` 都不出现。启动时带 `--approve` 才加载：

```bash
cd /path/to/project
pi --approve
```

注意 `pi install -l --approve` 里的 `--approve` 只授权**那一条 install 命令**（`pi install --help` 自述 “Trust project-local files for this command”），不等于让以后的会话自动信任；之后每次在该项目里启动仍需 `pi --approve`。

### 方式 3：Git 源（仓库公开为 `Xeltra233/pi-WakeGuard` 之后）

```bash
pi install https://github.com/Xeltra233/pi-WakeGuard
pi install git:github.com/Xeltra233/pi-WakeGuard
pi install -l https://github.com/Xeltra233/pi-WakeGuard
```

### 查看、更新与卸载

```bash
pi list                                      # 列出 settings 里的扩展
pi update --extensions                       # 只更新已安装的扩展
pi update https://github.com/Xeltra233/pi-WakeGuard
pi remove /path/to/pi-wakeGuard              # 按安装时用的 source 移除
pi remove https://github.com/Xeltra233/pi-WakeGuard
pi uninstall /path/to/pi-wakeGuard           # remove 的别名
```

从 settings 里手工删除对应条目同样生效。更新后可在已打开的会话里 `/reload`（重载扩展、skills、prompts、主题等），或重启 Pi。

---

## 命令

| 命令 | 作用 |
| :--- | :--- |
| `/wakeguard` | **直接切换模式**：`off` → `on`（立即探测一次）；启用中 → `off`（拆 gate、清 timer 与状态栏，不会自动复活） |
| `/wakeguard on` | 显式启用并立即探测一次；已启用时只报告当前状态，不重复探测、不重启周期 |
| `/wakeguard toggle` | 与裸 `/wakeguard` 完全等价，便于脚本显式书写 |
| `/wakeguard status` | 打印状态块：state / url（含来源 derived·explicit·none）/ interval / timeout / 停泊数 / 最近一次失败类别 / 最近一次探测结果 |
| `/wakeguard off` | 取消所有停泊请求（各自 `resolve(false)`）、中止在途探测、清 timer 与状态栏，回到 `off`；不会自动复活 |
| `/wakeguard check` | 主动探测一次，不改变启用状态；`off` 时也可用 |
| `/wakeguard url <url\|auto>` | 指定探针 URL；`auto` 表示按当前模型的 `baseUrl` 推导 |
| `/wakeguard interval <10m\|600000\|30s>` | 设置探测间隔（默认 `600000`ms）；下限 1000ms，超过 `setTimeout` 上限的值直接拒绝而不是截断 |

状态栏文案：`wakeguard off` / `wakeguard sleeping` / `wakeguard probing (N parked)`。

### CLI flag

| Flag | 说明 |
| :--- | :--- |
| `--wakeguard-url <value>` | 探针 URL 初值；**不启用**看门狗 |
| `--wakeguard-interval <value>` | 探测间隔初值（默认 10m；接受 `30s`、`10m`）；**不启用**看门狗 |

两个 flag 在 `session_start` 时读取，因此只会覆盖由命令行给出的初值；运行期用 `/wakeguard interval` 设过的值不会被后续会话切换抹掉。不存在 `--wakeguard-off`：加载态本来就是 `off`。

---

## 探针

- 单次 `GET`，**不发送任何凭据**（无 Authorization、无 API key），因此自定义 URL 不会泄漏 token；
- 请求头固定 `accept: application/json`、`cache-control: no-store`、`user-agent: pi-wakeguard/0.1`；`redirect: "manual"`，不跟随重定向；
- 超时 8000ms（同时覆盖响应体），正文最多读取 8192 个 JS 字符用于判定（`readBodyPreview` 上限，按 JS 字符串长度计，不等价于固定 8KB 字节）；
- 判定规则：

| 响应 | 判定 | 含义 |
| :--- | :--- | :--- |
| 任意状态码 + JSON 正文 | `reachable` | 接口在线。**401/403/429/503 的 JSON 错误体也算在线**——它们证明服务端在应答 |
| HTML 或空正文的 5xx | `unreachable` | 网关/关站页 |
| HTML 或空正文的 2xx/3xx/4xx | `untrusted` | 门户页、登录跳转、WAF 页；不算恢复 |
| 连接拒绝、超时、DNS 失败 | `unreachable` | 传输层故障 |

URL 推导：取当前模型的 `baseUrl`，剥掉已知端点后缀（`/chat/completions`、`/responses`、`/messages`、`/completions`、`/embeddings`、`/images/generations`），保留版本段（`/v1`），再补 `/models`；anthropic/claude 类 API 缺版本段时补 `/v1`。显式 `url` 优先；非 `http(s)` 或含用户名/密码的 URL 会被拒绝，查询串在状态输出中打码。

---

## 与 pi-unlimited-pvp 联动

PVP 在每次原生重试前同步 `emit` 一个请求对象，看门狗在监听回调里同步写入 `request.wait`（`Promise<boolean>`）；没有监听方赋值时 PVP 完全按原逻辑重试。频道名 `pi-wakeguard:before-retry:v1`。

- **看门狗 `off`** → `wait` 未赋值 → PVP 走原逻辑，零行为变化；
- 失败被判定为 **api**（有 HTTP 状态且响应为 JSON；含 400/401/403/429/503）→ 不探测、不 park，立即 `resolve(true)`，交回 PVP 重试；
- 失败被判定为 **outage**（连接拒绝/重置、DNS、`stream disconnected`、HTML 网关 5xx 等）→ park 并开始探测；
- 失败被判定为 **unknown**（无法归类的措辞）→ 只做**一次** classification probe：可达则 `resolve(true)` 回 `sleeping`，不可达则转入 `probing` 继续定时探测；
- 单独的 `timeout` 字样**不**作为 outage 信号（供应商常用它表述自身上游停顿）；
- `resolve(true)` → PVP 对同一 run 原生重试一次；`resolve(false)` → 只取消这一次 run，不关闭 PVP、不改变模式与成功计数。

取消面：`/pvp off`、用户 abort（Esc/Ctrl+C）、模型切换、会话切换/分叉、`session_shutdown`/`/reload`、提交新 prompt 都会 `abort` 该请求的 `signal`；看门狗取消对应停泊请求使 PVP 立即收尾，迟到的 `resolve(true)` 不会复活旧 run。

**没有 PVP 时**：看门狗在 `turn_end` 观察到 `stopReason === "error"` 的失败回合后自行进入探测，只观测与恢复，不阻塞回合本身。`stopReason === "aborted"` 只取消 gate、保持静默——用户主动停止不是接口证据，不能变成探测流量。

---

## 默认值

| 项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| 加载状态 | `off` | 必须 `/wakeguard`（或 `/wakeguard on`） |
| 探测间隔 | `600000`ms（10 分钟） | `/wakeguard interval` 可改，下限 1000ms |
| 探测超时 | `8000`ms | 覆盖连接与响应体 |
| 探测方式 | 无凭据 `GET <baseUrl>/models` | 由模型 `baseUrl` 推导 |

---

## Pi 1.7.0 兼容性

本次核对的 [npm `latest`](https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest) 为 **1.7.0**。Pi 从 1.6.1 起也为 HTTP 4xx/5xx 触发 `after_provider_response`；0.1.2 修复由此暴露的分类问题：即使已经收到状态码，仍读取错误正文中的 JSON 证据，避免响应头缺失或误标 `Content-Type` 时把供应商错误误判为断网。正文中的状态码必须与实际记录一致；HTML 网关故障、流连接中断仍按故障处理。

`npm test` 先构建，再运行分类边界用例和真实 Pi CLI 的八个场景：加载静默、故障恢复、停泊时关闭、JSON 401、JSON 503、裸命令切换、误标 Content-Type 的 JSON 503、缺失 Content-Type 的 JSON 401。恢复后的静默窗口在 **CLI 进程仍存活时**观察，不以进程退出后的零流量冒充定时器清理证据。

联动验收使用开发依赖中的真实 **PVP 0.2.5**，固定到提交 [`9dfdd58`](https://github.com/Xeltra233/pi-unlimited-pvp/commit/9dfdd58c5e9390354d8b3d760d23e406df0fc2e3)，不再要求相邻目录存在另一个仓库。HTTP 服务和配置目录均为测试隔离资源，不使用真实供应商凭据。

本轮实际运行环境为 Windows / Node.js 26.13.1 / Pi 1.7.0：`npm test` 退出码 **0**（TypeScript 构建、**11** 个分类用例、**8** 个真实 CLI 场景通过）；`node test/cadence-probe-cli.mjs --probes 3 --interval-ms 1000` 退出码 **0**，探测间隔为 1020ms / 1012ms，成功后回到 `sleeping` 并完成清理。停泊期间关闭的 CLI 按预期退出 1，只发送原请求、不重试；这是取消成功，不是验收失败。

本轮未复跑旧版本矩阵、10 分钟完整周期、真实外部供应商或交互 TUI 视觉验收；不据此声明这些范围已通过。

---

## 历史验证记录（非本轮复跑）

环境：win32，本地受控 HTTP fixture，`PI_OFFLINE=1` 与独立 `PI_CODING_AGENT_DIR`，不使用真实凭据。**版本来源分开写**：行为验收（五场景、独立矩阵）由 harness 读取开发依赖 `@earendil-works/pi-coding-agent@1.3.0` 的 `package.json` 并 spawn 同一份 `dist/bundle/cli.js`，故实际 CLI 为 **1.3.0**；全局 CLI **1.4.0** 只用于 `--help` 与安装/卸载命令 smoke，不能把两者混为同一个版本号。

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` / `npm run build`（CLI 无关） | `tsc --noEmit` 与 `tsc` 均退出码 0（`EXIT_TYPECHECK=0` / `EXIT_BUILD=0`） |
| `npm test`（`node test/pi-cli-wakeguard.mjs`，spawn 开发 CLI **1.3.0** + 真实 `pi-unlimited-pvp`） | `EXIT_TEST=0`，`PASS real Pi CLI + real PVP`。六场景退出码与计数：`C-loaded-off` exit 0 / probes 0 / chats 1；`A-recover` exit 0 / probes 2 / chats 2（关站→恢复→仅一次原生重试）；`B-off-while-parked` exit 1（供应商失败，未重试）/ probes 1 / chats 1；`D-structured-401` exit 0 / probes 1 / chats 2（JSON 401 不 park，PVP 自行重试成功）；`E-structured-503-json` exit 0 / probes 1 / chats 2（JSON 5xx 同属供应商错误，不 park）；`F-bare-toggle` exit 0 / probes 1 / chats 1（裸 `/wakeguard` 开→探测一次→再关，后续回合不被 park） |
| 独立冻结 RPC 矩阵 `node smoke.mjs`（CLI **1.3.0**，harness md5 冻结，最终版独立复跑一次） | exit=0，`VERDICT total=70 pass=70 fail=0`：真实 reload ack 与命令重载、模型切换后旧 prompt 不 replay（`replays=0`）、有界计数 2 次成功后 PVP 自动 OFF 且清状态、取消/abort 后 `parked=0`、恢复后仅一次原生重试、静默窗口内 probe/chat 均为 0。这是本仓库联动行为的整体通过结论 |
| 独立 RPC 周期测量（真实 Pi RPC + 真实 PVP） | `FINAL pass=true`：A 段关站→恢复→仅一次重试→`sleeping`，随后 2600ms 内额外探测 0；同会话第二次关站再次接管；B 段加载态 off，探针 0、发送 19 次请求 |
| `pi -e . --help`（全局 CLI **1.4.0**） | 退出码 0，自注册 flag 出现在帮助里；`pi -e <pvp> -e <wg> --help` 退出码 0（不以此断言 flag 数量）。 |
| Pi 插件命令隔离验收（全局 CLI **1.4.0**，独立 `PI_CODING_AGENT_DIR` + `PI_OFFLINE=1`，真实本地产品包） | `pi install <本地路径>` exit 0、`pi list` exit 0、`pi update --extensions` exit 0、`pi remove <安装时 source>` / `pi uninstall <安装时 source>` exit 0；`pi remove <包名>` 对路径安装 exit 1（`No matching package found`），故卸载必须用安装时的 source。 |

**未验证范围**：真实外部供应商端点未验收（只用本地受控 HTTP fixture）；交互 TUI 的状态栏/挂件外观未截图验收，仅通过非交互/RPC 的 `setStatus`/`notify` 输出核对；npm 尚未发布。早期 `final-verify-pi-rpc-cancel-matrix.log` 为过程记录，其 `liveAbort` 场景已由上述冻结 70/70 矩阵的取消/abort cleanup 断言完整覆盖并通过，不再列为未决项。

---

## 本地开发

```bash
npm ci                   # 按锁文件安装 pi 1.7.0 与固定 PVP 验收依赖
npm run typecheck        # tsc --noEmit
npm run build            # tsc，输出 dist/
npm test                 # 构建 + 分类边界回归 + 真实 CLI 联动验收
node test/cadence-probe-cli.mjs --probes 3 --interval-ms 1000  # 缩短节律验收
```

`package.json` 的 `files` 为 `src` / `dist` / `README.md`，`pi.extensions` 指向 `./src/index.ts`。

---

## 许可

[MIT License](LICENSE)
