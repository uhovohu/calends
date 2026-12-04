# 线上部署（calends.uhovohu.com）

- 本仓库是 imetn/calends 的私有部署仓库，`upstream` 指原仓库，`origin` 是 uhovohu/calends
- 线上配置只在 `deploy/wrangler.jsonc`（域名、D1 数据库 ID、关统计），上游文件不改
- Cloudflare Worker `calends`，D1 数据库 `calends`；密钥 `SETUP_TOKEN` 只在首次设密码时用
- 部署：`CALENDS_LOCAL=deploy npm run deploy`（构建 → 部署 → 执行 D1 迁移）

## 跟上游升级

1. 网页「设置」里导出备份
2. `git fetch upstream && git merge upstream/main`
3. 看上游 `wrangler.jsonc` 有没有新增绑定、定时任务、变量：`git diff <合并前>..upstream/main -- wrangler.jsonc`，有就同步进 `deploy/wrangler.jsonc`
4. `npm ci && CALENDS_LOCAL=deploy npm run deploy`，再 `git push`
