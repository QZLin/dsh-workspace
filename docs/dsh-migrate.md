# 自动 bump DSH 版本

[工作流](../.github/workflows/dsh-migrate.yml)只有 `actions/checkout@v7` 和 `QZLin/dsh-migrate-bot@v3` 两步，直接调用 Action，不使用 reusable workflow。

修改该 workflow 的 push 和手动 `workflow_dispatch` 会运行迁移。同一仓库通过 concurrency group 串行执行。

内联配置使用 `target: latest`（包括预发布 DSH 标签）和 `autoMerge: true`。bot 更新 DSH 兼容声明、保留原有最低支持版本，并按默认策略递增插件自身 patch 版本。`beforeChecks` hook 执行 `pnpm install --frozen-lockfile`，检查命令为 `pnpm run check` 和 `pnpm test`；本插件依赖 Web composition 的 `workspaceRegistry`，因此关闭内置 boot/web 检查。这个最简流程不验证真实 Web Host 或原生 CLI IPC。

检查通过后，bot 创建 proposal PR 并尝试自动合并；检查失败时保留 draft PR，不调用模型或修复源码。仓库规则阻止合并时，PR 保持打开。检查输出见 Actions 摘要和 proposal，不另行上传 artifact。

工作流使用自动生成的 `GITHUB_TOKEN`，需要 `contents: write`、`issues: write` 和 `pull-requests: write`。仓库需允许 GitHub Actions 创建 PR，并允许 merge commits；分支保护和 required checks 仍然生效。

bot 将状态保存在 `dsh-migrate/state`，proposal 保存在 `dsh-migrate/proposal`；state 分支不应合并到默认分支。
