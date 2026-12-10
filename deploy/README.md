# Calends 自有副本

部署见 `~/.claude/reference/servers/services/calends.md`

## 自加功能

本仓库在上游之外加的功能，逻辑放在 `app/src/fork/`（及 `shared/net-spend.ts`），文案放在各语言的 `fork.json`；上游文件里只留最少的调用和开关判断。设置页「自定义功能」里逐项开关（默认全开），关掉即刻恢复上游原版：

- **钱包按真实扣款显示**（本机浏览器开关 `fork:wallet-simple`）：钱包卡片和总览钱包不按月平均，余额账户写下一笔扣款、哪天前要充多少；没记余额的写从今天到月底要扣多少（今天的也算；月底最后 3 天截到下个月月底）
- **报表顶部的真实净支出**（本机浏览器开关 `fork:report-net`）：三张卡（付出去 − 收回来）和分割线，组件与图表独立在 `app/src/fork/net-report.tsx`、`app/src/fork/net-charts.tsx`
- **订阅图标统一圆角**（本机浏览器开关 `fork:icon-radius`）：在 `<html>` 上加 `.fork-icon-radius`，上游已把基础图标改成 22.5%，`app/src/fork/fork.css` 只补上列表行、日历、详情页等仍用固定圆角的地方，统一按图标边长 22.5% 计算
- **域名图标铺满显示**（本机浏览器开关 `fork:domain-icon-fill`）：域名分类上传的整块内嵌图片按普通订阅图标铺满显示，不再套注册商图标框
- **合租提醒只在前 3 天和当天**（服务端 `prefs['fork:carpool-no-7d']`，经 `PATCH /api/prefs` 读写，不改动 `PREF_KEYS` 和 MCP 接口说明）：Worker 定时提醒跳过到期前 7 天，只在前 3 天、当天及逾期后提醒；关掉后恢复上游的前 7 天提醒

合并上游时，冲突只会出现在 `Wallet.tsx`、`Overview.tsx`、`Report.tsx`、`Settings.tsx`、`marks.tsx`、`worker/notify.ts` 里调用 `fork/` 或判断开关的那几行。
