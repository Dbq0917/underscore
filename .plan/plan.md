# 模板设置热更新：版本化、原子切换、回滚与产物绑定

## 事故根因
1. 全局可变 `_.templateSettings`：中途可被改一半，同一批模板可能混用两套设置；打错的转义符是字符串/正则，编译期不报错。
2. 编译产物（`_.template` 返回的函数）不带"用的是哪一套设置"的标记，日志无法判断当前生效版本，也无法在设置切换后让旧产物失效。
3. 回滚只改设置、不换产物：已编译函数闭包固化旧逻辑，回滚后新旧不一致。

## 守护目标（用户原话拆解）
- 编译产物必须带设置版本标记；换过设置后，旧设置下缓存/登记的产物取不到（按版本失效）。
- 一套设置整体生效或整体退回，不允许半套中间态（先校验、后原子发布）。
- 回滚后，新编译的与早先该版本下编译的产物是同一套。
- "当前用哪套"由最后一次**成功**的发布决定；校验失败的半截设置不能用于后续编译。
- 错误转义符要在发布前的校验/试运行阶段被拦下，而不是渲染成空白页。

## 方案
### 新增 modules/_templateRevisions.js（内部模块）
- 不可变修订版（revision）注册表：每个 revision = { id, settings(深冻结快照), createdAt, note }。
- `currentRevisionId` 指针；发布流程 validate -> snapshot/freeze -> 原子换指针，失败不移动指针。
- 编译产物登记表 `artifacts`：revisionId -> 计数/弱引用集合；`_.template` 编译时登记并打 `template.revision = id` 标记。
- API（挂到 `_` 上，经 index.js 导出 + mixin）：
  - `_.configureTemplateSettings(settings, note)`：校验+原子发布，返回新 revision 描述；失败抛错且当前版本不变。
  - `_.rollbackTemplateSettings(revisionId?)`：原子切回已注册的旧版本（默认上一版），返回该 revision。
  - `_.currentTemplateRevision()`：返回当前 revision 描述 {id, settings, createdAt, note}。
  - `_.templateRevisions()`：列出已注册版本（审计/日志）。
- 校验内容 `validateTemplateSettings`：
  - 三个字段若提供必须是 RegExp；`variable` 若提供必须是裸标识符（沿用 bareIdentifier 规则）。
  - 试运行编译：用样例文本走一遍编译+渲染（含 escape/interpolate/evaluate 三种语法样例），编译或渲染抛错则发布失败；并检测渲染结果非空/占位符被替换（防止"白花花一片"静默空渲染——要求至少一个样例产生预期输出）。

### 改造 modules/template.js
- 编译入口从"直接读可变 `_.templateSettings`"改为读 revision 注册表当前快照（仍兼容老的 `_.templateSettings = {...}` 直接赋值：通过 getter/setter 把直接赋值路由到 configure，保证旧测试与旧用法不破坏原子性）。
- 编译出的 template 函数带 `revision`（id）与 `templateSettings`（冻结快照引用）属性；每次编译在登记表登记。
- 设置发布新 revision 后：登记表中旧 revision 产物标记为 stale；提供 `_.isStaleTemplate(fn)` 判断；渲染入口可选地在 stale 时抛错/告警（默认抛 `TemplateRevisionError`，杜绝"回滚后还按坏的那套出字"）。通过 `_.template(text, settings)` 显式传 settings 的调用走一次性快照、不进共享登记表（行为与今天一致）。

### 兼容 `_.templateSettings` 直接赋值（现有测试依赖）
- 在 underscore 对象上用 defineProperty 定义 `templateSettings`：getter 返回当前 revision 的冻结设置；setter 内部调用发布流程（校验失败抛错、保留旧版）。templateSettings.js 改为首次初始化 revision 0。

### 测试 test/utility.js 追加
1. 产物带 revision 标记；发布新版本后旧产物 isStale，再渲染抛错/取不到旧缓存。
2. 坏设置（错误转义正则/非正则字段/试运行空渲染）发布失败，当前版本不变，后续编译仍用旧好版本。
3. 原子性：发布抛错时不存在半套设置（三个字段要么全是新的要么全是旧的）。
4. 回滚：回滚后当前 revision 与目标版本一致；回滚后新编模板与该版本早先产物同 revision、输出一致。
5. 显式 settings 参数的模板不受全局发布影响。
6. 旧用法 `_.templateSettings = {...}` 仍工作且走原子发布。

### 验证
- `npx qunit test/`（先 npm run bundle 准备产物，或直接对 modules 跑 node 验证脚本）
- `npx eslint modules/*.js test/*.js`

## 完成状态（全部完成）
- 新增 `modules/_templateRevisions.js`（不可变修订注册表、校验、试运行、原子指针、陈旧检测）
- 新增 `modules/_compileTemplate.js`（无全局状态的纯编译器）
- 新增 `modules/templateRevision.js`（公开 API：configure/rollback/current/list/isStale/stale）
- 改造 `modules/templateSettings.js`（访问器 + Proxy/ES5 视图，旧式就地赋值路由到原子发布）
- 改造 `modules/template.js`（产物打 revision 标记，陈旧产物渲染抛 TemplateRevisionError）
- `modules/index.js` 导出新 API；测试新增 7 个用例，更新 #2911 与 treeshake 容差
- `npm test` 全绿：eslint 通过，215/215 qunit 用例通过
