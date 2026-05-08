# Multi-Page Automation

一个用于批量跑通 ChatGPT OAuth 注册 / 登录流程的 Chrome 扩展。

当前版本以侧边栏为主控，支持单步执行、整套自动执行、停止当前流程、CPA 多地址管理，以及通过 DuckDuckGo / QQ / 163 / Inbucket / cf-tempmail 获取验证码。

当前 `Auto` 已支持：

- 每个 CPA 独立运行次数
- 多个已保存 CPA 地址自动轮换
- `cf-tempmail` 域名按成功 / 按 CPA 切换轮换
- `cf-tempmail` 英文单词子域名邮箱

## 快速开始

### 环境要求

- Chrome 浏览器
- 已开启扩展开发者模式
- 可正常访问的 CPA 管理面板
- 至少准备一种验证码接收方式：
  - DuckDuckGo `@duck.com` + QQ / 163 / Inbucket 转发
  - 手动填写一个可收信邮箱
  - `cf-tempmail`
- 如果使用 `QQ` / `163` / `Inbucket`，对应页面本身要能正常打开

### 安装步骤

1. 打开 `chrome://extensions/`
2. 开启“开发者模式”
3. 点击“加载已解压的扩展程序”
4. 选择本项目目录
5. 打开扩展侧边栏
6. 点击侧边栏里的 `配置页`，先把长期配置填好

### 推荐使用顺序

1. 先在配置页维护 CPA 地址池、邮箱服务和默认配置
2. 回到侧边栏确认当前 CPA 地址、邮箱、密码和验证码策略
3. 先单步执行到步骤 4，确认验证码链路稳定
4. 再考虑使用 `Auto`

## 配置页怎么填

配置页的数据统一持久化到 `chrome.storage.local`。适合维护长期默认值，不会像运行时状态那样在一次流程结束后就散掉。

### 1. CPA 地址池

- 每一项都要同时填写：
  - `CPA 地址`
  - `管理密钥`
- 适合你有多个面板时做统一维护
- 侧边栏里可以从“已保存”下拉直接选择

### 2. cf-tempmail

需要填写：

- `CF 邮箱地址`
  - 对应 `workerDomain`
- `后缀列表`
  - 每行一个后缀
- `CF 邮箱密码`
  - 输入明文，保存时会自动转成 base64

### 3. 插件默认配置

这里决定侧边栏初始值，包括：

- 默认 CPA 地址
- 默认 CPA 管理密钥
- 自动轮换 CPA
- 每个 CPA 运行次数
- 默认邮箱服务
- 默认 `cf-tempmail` 后缀
- `cf-tempmail` 域名轮换策略
- `cf-tempmail` 子域名邮箱开关
- 验证码等待秒数
- 是否首轮先重发验证码
- Inbucket 默认主机 / 邮箱名
- 自定义密码

## 侧边栏怎么用

### CPA 地址 / 管理密钥

侧边栏支持两种方式：

- 直接手动填写当前要用的 CPA 地址和管理密钥
- 从“已保存”下拉里选择配置页里维护的地址池

管理面板 OAuth 页面地址示例：

```txt
http(s)://<your-host>/management.html#/oauth
```

步骤 1 和步骤 9 都依赖这个地址。

### 邮箱

步骤 3 使用的注册邮箱有三种来源：

- 手动填写
- 点击 `Auto` 从 DuckDuckGo Email Protection 自动获取新的 `@duck.com`
- `cf-tempmail` 模式下点击 `创建`

### 密码

- 留空：自动生成强密码
- 手动输入：使用自定义密码
- 可通过按钮切换显示 / 隐藏

实际使用的密码会同步回侧边栏。

### 邮箱服务

支持四种验证码来源：

- `163`
- `QQ`
- `Inbucket`
- `cf-tempmail`

说明：

- `QQ` 和 `163` 直接轮询网页邮箱
- `Inbucket` 通过配置的 host + mailbox 访问邮箱页面
- `cf-tempmail` 通过 API 创建邮箱、轮询邮件、删除地址

只有当邮箱服务选择 `cf-tempmail` 时，`CF 域名轮换` 配置才会实际生效。
只有当邮箱服务选择 `cf-tempmail` 时，`CF 子域名邮箱` 开关才会实际生效。

### Auto 运行次数与轮换

- 右上角 `运行次数` 表示“每个 CPA 跑几次”，不是总次数
- 如果没开 `自动轮换 CPA`，那就只跑当前 CPA 的 `N` 次，然后停止
- 如果已保存 CPA 地址大于 1 个，并且开了 `自动轮换 CPA`，则会按地址顺序逐个切换
- 每个 CPA 都会独立跑满 `N` 次，最后一个 CPA 跑完后直接停止，不会从头循环
- 失败重试只补当前轮，不会提前切到下一个 CPA
- `CF 域名轮换` 仅在 `mailProvider = cf-tempmail` 时生效：
  - `不轮换`：始终使用当前后缀
  - `每成功一次轮换`：每成功一轮就切到下一个后缀
  - `每切换一个 CPA 轮换`：当前 CPA 的 N 次共用同一个后缀，切到下个 CPA 时再换
- `CF 子域名邮箱` 仅在 `mailProvider = cf-tempmail` 时生效：
  - 开启后：创建地址时会按 `word.<基础后缀>` 生成
  - `word` 来自内置 `3-6` 字符英文单词词库
  - 只影响真实创建域名，不会改写基础后缀轮换状态

### 等码与重新获取

- `验证码等待秒数` 决定首次取码前的等待时间
- 默认行为：等待指定秒数后直接去邮箱取码
- 只有勾选“首轮等码时先重新获取验证码”时，才会在冷却后点击重发

这块就是为了避免 OpenAI 已经发了验证码，你这边还手贱一直点重发，把邮件顺序搅乱。

## 9 步流程说明

### Step 1: Get OAuth Link

通过 `content/vps-panel.js`：

- 打开 CPA OAuth 面板
- 等待 `Codex OAuth` 卡片出现
- 点击“登录”
- 读取授权链接

### Step 2: Open Signup

通过 `content/signup-page.js`：

- 打开授权链接
- 查找 `Sign up / Register / 创建账户`
- 自动点击进入注册流程

### Step 3: Fill Email / Password

- 自动填写邮箱
- 自动填写密码
- 支持先填邮箱再切密码页的流程
- `cf-tempmail` 缺邮箱时会自动兜底创建

### Step 4: Get Signup Code

根据邮箱服务配置轮询验证码。

支持：

- `content/qq-mail.js`
- `content/mail-163.js`
- `content/inbucket-mail.js`
- `background.js` 里的 `cf-tempmail` API 轮询

### Step 5: Fill Name / Birthday

随机生成人名和生日。

当前兼容两种页面：

- 页面要求填写 `birthday`
- 页面要求填写 `age`

### Step 6: Login via OAuth

重新打开 OAuth 链接，用刚注册的账号登录。

### Step 7: Get Login Code

与步骤 4 类似，但用于登录验证码。

### Step 8: Manual OAuth Confirm

名字还叫 `Manual OAuth Confirm`，但现在实际行为已经是自动优先：

- 检测授权确认页
- 自动寻找“继续”按钮
- 使用 Chrome debugger 输入事件点击
- 监听本地回调地址

### Step 9: CPA Verify

回到 CPA 面板：

- 填写 localhost 回调地址
- 提交回调 URL
- 等待认证成功

## 邮箱服务细节

### QQ / 163

- 通过网页邮箱轮询
- 按关键词匹配验证码邮件

### Inbucket

仅当 `Mail = Inbucket` 时使用。

填写：

- `Inbucket 主机`
- `Inbucket 邮箱名`

脚本会打开：

```txt
https://<your-inbucket-host>/m/<mailbox>/
```

### cf-tempmail

当 `Mail = cf-tempmail`：

- 步骤 3 通过 `admin/new_address` 创建临时邮箱
- 可选开启子域名邮箱，按 `word.<基础后缀>` 创建地址
- 步骤 4 / 7 通过查看邮件 API 轮询验证码
- 成功时会删除本轮创建的地址
- 步骤 3 之后最终失败时，也会尝试删除本轮地址

补充：

- `word` 来自内置英文单词词库
- 单词长度固定在 `3-6`
- 基础后缀轮换仍然只看你配置的后缀列表，不会把随机子域名写回默认域名

当前提码逻辑已经做了防误判：

- 优先正文关键词附近的验证码
- 跳过 MIME 头、UTC `m=+...` 时间戳、普通业务编号等脏数据

## Auto 模式

点击右上角 `Auto` 后，后台会按顺序跑完整流程。

当前逻辑：

1. 步骤 1 获取 CPA OAuth 链接
2. 步骤 2 打开注册页
3. 优先尝试 Duck 邮箱自动获取
4. Duck 获取失败则暂停，等你补邮箱后继续
5. 继续执行步骤 3 到步骤 9

补充：

- `运行次数` 是每个 CPA 的运行次数
- 开启 `自动轮换 CPA` 后，只有已保存 CPA 地址池大于 1 个才会轮换
- 如果邮箱服务是 `cf-tempmail`，会按你配置的域名轮换策略切换后缀
- 如果开启了 `cf-tempmail` 子域名邮箱，实际创建地址会变成 `word.<当前基础后缀>`

### 特殊分流

- 步骤 5 之后，有概率会直接进入授权确认页
- 这种情况下流程会跳过步骤 6 和步骤 7，直接进步骤 8

## 常见问题与排错

### 1. 步骤 8 经常失败

优先检查：

- OAuth 同意页 DOM 是否变了
- “继续”按钮文案是不是改了
- Chrome debugger 是否还能附加
- localhost 回调是否真的触发

### 2. cf-tempmail 取码不稳定

优先检查：

- `workerDomain`
- 后缀列表
- 管理员密码
- 邮件正文是否真的包含验证码

### 3. CPA 面板打不开或点不到

优先检查：

- 当前地址是否仍然是 `/management.html#/oauth`
- 面板 DOM 是否变化
- 相关按钮文案是否变化

### 4. Duck 自动获取失败

直接在侧边栏手填邮箱继续，不要死磕。

## 状态与数据

### `chrome.storage.local`

保存长期配置：

- CPA 地址池
- 默认 CPA 地址 / 管理密钥
- 自动轮换 CPA
- 每个 CPA 运行次数
- `cf-tempmail` 配置
- 默认邮箱服务
- 默认 `cf-tempmail` 后缀 / 域名轮换策略 / 子域名邮箱开关
- 验证码等待秒数
- Inbucket 默认值
- 自定义密码

### `chrome.storage.session`

保存运行时状态：

- 当前步骤
- 每一步状态
- OAuth 链接
- 当前邮箱
- 当前密码
- 当前选中的 CPA 地址
- 当前 `cf-tempmail` 后缀
- localhost 回调地址
- tab 注册信息
- 本轮日志

## 项目结构

```txt
background.js              后台主控，编排 1~9 步、Tab 复用、状态管理
manifest.json              扩展清单
data/names.js              随机姓名、生日数据
content/utils.js           通用工具：等待元素、点击、日志、停止控制
content/vps-panel.js       CPA 面板步骤：Step 1 / Step 9
content/signup-page.js     OpenAI 注册 / 登录页步骤：Step 2 / 3 / 5 / 6 / 8
content/duck-mail.js       Duck 邮箱自动获取
content/qq-mail.js         QQ 邮箱验证码轮询
content/mail-163.js        163 邮箱验证码轮询
content/inbucket-mail.js   Inbucket 验证码轮询
sidepanel/                 侧边栏 UI
options/                   配置页与使用教程
tests/                     Node 回归测试
```

## 调试建议

- 先看侧边栏日志
- 再看 Service Worker 控制台
- 再看目标页面 content script 控制台
- 某一步持续失败时，优先怀疑页面结构变了，不要先怀疑玄学

## 安全说明

- 长期配置保存在浏览器本地
- 运行时状态只保存在当前会话
- 没有硬编码你的 CPA 地址、密码或账户
- 邮箱和密码会被记录到本轮 `accounts`，便于追踪执行结果
