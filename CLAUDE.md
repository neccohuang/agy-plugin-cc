# agy-plugin-cc

Claude Code 外掛，把工作交給 agy（Antigravity CLI）。使用方式見 `README.md`。文件用繁體中文；程式碼、註解、commit 訊息與 CLI 輸出用英文。

## 規則

- 零相依套件，只用 Node.js 內建模組（>= 20.3），ESM `.mjs`，`// @ts-check` 加 JSDoc。
- 只有 `plugins/agy/` 會被安裝，執行期程式碼都放在裡面。
- 權限靠 `src/agy/settings.mjs` 的規則與 sandbox，不靠提示詞。不使用 `--dangerously-skip-permissions`，不修改使用者的 agy 設定。
- 不經過 shell 執行外部程式；使用者文字一律從 stdin 傳入。
- 檢查不完整時要拒絕或封鎖，不能只是略過，也不能回報成功。
- 不 push、不 merge，不刪除有未提交修改的 worktree。
- 修改後執行 `npm test`（使用 `tests/fixtures/fake-agy.mjs`，不耗額度）。改到權限或執行方式時，另外用真實的 agy 驗證。

## agy 的實際行為（1.5.31、1.5.32 實測，文件沒有寫）

- headless 模式遇到需要詢問的動作時，整個回合會中止，但仍回報 `SUCCESS`、exit 0 和空的回應。`run.mjs` 會在同一個 session 中請它繼續。
- 明確的 `deny` 不會中止回合，優先於 `allow`，也適用於 subagent。所以能預期的動作要列成 `deny`。
- `write_file`、`read_file` 規則也會限制 sandbox 中的 shell 指令。
- 超過約 190 KB 的訊息會被無聲截斷，所以大型內容寫成檔案讓它讀。
- 中斷 agy 時，它執行的指令會變成孤兒程序，因此要自行終止整個程序樹。
- stdin 格式：`{"event":"user","message":{"role":"user","content":"..."}}`。
- 每個指令都有自己的程序群組，shell 立刻結束，背景程序會直接掛在 PID 1 之下。macOS 又看不到 `sleep`、`sh` 等系統程式的環境變數，所以 `leftovers.mjs` 合併多種證據，不確定的只回報。
- 封鎖 `read_file(.git)` 不影響 agy 本身，只影響它執行的指令。
- 模型名稱多半帶有等級（`gemini-4-neon-low`），和不同的 `--effort` 一起用會被拒絕；不帶等級的名稱（`gemini-4-neon`）可以搭配 `--effort`。由 `chooseModel` 處理。
- 沒有讀取指定網址的工具，只有 `search_web`。

## 結構

`scripts/` 是進入點與 hooks；`src/agy/` 包裝 agy；`src/jobs/` 管理任務（launcher → 獨立的 worker → store）；`src/git/` 處理 diff 與 worktree；`src/cli/` 是指令與輸出；`skills/` 是 slash commands。
