# agy-plugin-cc

在 Claude Code 中使用 **agy**（Google Antigravity CLI）：交辦任務、審查程式、搜尋網路，不用離開目前的對話。

Claude 負責對話，agy 在背景以獨立的 agent 執行，並使用您自己的 Antigravity 帳號與額度。

## 安裝

需要 Claude Code、Node.js 20.3 以上、git，以及已登入的 agy 1.5 以上（`agy login`）。

```text
/plugin marketplace add neccohuang/agy-plugin-cc
/plugin install agy@agy-plugin-cc
/reload-plugins
/agy:setup --language 繁體中文
```

開發時可直接使用 `claude --plugin-dir ./plugins/agy`。

## 用法

最簡單的方式是 `/agy` 加上想做的事，Claude 會選擇指令：

```text
/agy 登入失敗時沒有顯示錯誤，幫我修好
/agy 檢查我剛剛改的程式碼
/agy 查一下 Node.js 26 有哪些不相容的變更
/agy 目前進度如何
```

| 指令 | 功能 |
|---|---|
| `/agy:task [--write] <描述>` | 一般任務，加 `--write` 才會修改檔案 |
| `/agy:rescue [--write] <問題>` | 找出棘手問題的根本原因 |
| `/agy:review [--base <ref>] [重點]` | 審查未提交的修改，或整個分支 |
| `/agy:adversarial-review [--base <ref>] [重點]` | 質疑設計，主動找出會失敗的情況 |
| `/agy:research <問題>` | 搜尋網路並附上來源，看不到您的專案 |
| `/agy:resume [--job-id <id>] <內容>` | 接續先前的任務，或回答 agy 的問題 |
| `/agy:transfer` | 把目前的 Claude 對話交接給 agy |
| `/agy:status`、`/agy:result [--diff]`、`/agy:cancel` | 查看進度、結果、取消任務 |
| `/agy:cleanup <job-id>` | 移除任務的 git worktree |
| `/agy:models` | 列出可用模型，並選擇預設的模型與思考深度 |
| `/agy:usage` | 剩餘額度 |
| `/agy:setup` | 檢查安裝、修改預設值 |

選項要放在描述**之前**；寫在描述裡的 `--write` 只會被當成文字。

| 選項 | 說明 |
|---|---|
| `--background` | 背景執行，完成時 Claude 會收到通知 |
| `--model <id>`、`--effort <等級>` | 指定模型與思考深度，可用的組合見 `/agy:models` |
| `--scope <資料夾>` | 只允許修改這裡（可重複） |
| `--worktree` | 在獨立的 worktree 與分支中修改。有未提交的修改時，需再加 `--include-uncommitted` 或 `--exclude-uncommitted` |
| `--timeout <秒>` | 預設 1800 秒 |

Claude 也能透過 subagent `agy:agy-agent` 自行把工作分給 agy，例如：「你負責架構，agy 負責單元測試」。

### 停止前自動審查（預設關閉）

`/agy:setup --enable-review-gate` 只對目前的專案生效。開啟後，Claude 每次準備結束時，如果未提交的程式碼有變動，agy 會先檢查，發現具體缺陷就請 Claude 處理，最多連續兩輪。agy 失敗或額度用完時不會卡住 Claude。這個功能會消耗額度。

## 權限

限制由 agy 的權限規則與系統 sandbox 執行，不是只靠提示詞。設定只用於當次任務，不會修改您的 agy 設定，也不使用 `--dangerously-skip-permissions`。

| | 讀專案 | 改檔案 | 執行指令 | 網路 |
|---|---|---|---|---|
| 預設（含所有審查） | ✅ | ❌ | ❌ | 只有搜尋 |
| `--write` | ✅ | ✅ 限專案或 `--scope` | ✅ 在 sandbox 中 | 只有搜尋，指令不能連網 |
| `research` | ❌ | ❌ | ❌ | 只有搜尋 |

- `.env`、`*.pem`、`*.key`、`credentials.json` 等機密檔不會放進審查內容，agy 與它執行的指令也不能讀取，包含子資料夾和被 git 忽略的資料夾。無法檢查的資料夾會整個封鎖；無法可靠檢查整個專案時，任務不會啟動。
- 這些檔案如果曾經 commit 或 staged，`--write` 任務就不能讀取 git 資料，因此 `git log`、`git diff` 也不能用，結果中會說明。
- **擋不住的情況**：保護只依**檔名**判斷，寫在一般程式碼裡的密碼無法辨識；`git add` 後又移除、從未 commit 的檔案，也可能還留在 git 的儲存區；`node_modules` 等套件資料夾只檢查 `.env` 和 `.npmrc` 這類設定檔。
- 如果環境中有 `GEMINI_API_KEY`，`--write` 任務會改用 agy 的登入，不把金鑰交給指令。沒有登入時會拒絕執行，除非設定 `--allow-key-in-write-jobs`。代理伺服器網址中的密碼無法隱藏，只會警告。
- 任務結束時，會停止能確認屬於 agy 的背景程序。無法確認的不會停止，只會列出，這時 `--worktree` 任務不會自動 commit；在您處理之前，也不能在同一個資料夾開始新的 `--write` 任務。停不掉或無法檢查時，`--write` 任務會算失敗。
- **背景程序可能漏掉**：外掛只能定期查看執行中的程序。很快就脫離 agy 的系統程式（例如 `sleep`）多半只會列出；如果它又離開了專案資料夾，就可能完全沒有列出。
- `.git`、`.claude`、`.github/workflows`、`.husky` 等設定不能修改。外掛不會 push 或 merge；只有 `--worktree` 任務會在自己的分支上 commit。
- `--write` 不能連網，因此 agy 無法安裝套件，請先自行安裝。
- sandbox 允許指令寫入系統暫存目錄。
- 如果您在自己的 agy 設定中允許了 `command` 或 `write_file`，這些規則可能也適用於 `--write` 任務。`/agy:setup` 會提醒您。

**隱私**：agy 讀到的程式碼會送往 Google 或您選擇的模型供應商；結果會回到 Claude 的對話。`/agy:transfer` 會送出對話中的文字，不含工具輸出。任務紀錄存在 `~/.config/agy-plugin/`。

## 結果的可信度

「Files changed」、「Commands run」與 exit code 由外掛從 git 和實際執行紀錄取得。被 git 忽略的檔案有變動時會另外列出，套件與快取資料夾不檢查，會標為 not checked。這類檔案太多（超過 2 萬個）而無法全部比對時會警告；有指定 `--scope` 時，開始前就無法比對則不會執行，結束後才無法比對則算失敗。`<agy-output>` 內是模型自己的說法，請自行判斷。審查結果中的檔案與行號會另外核對，不存在時會標示 ⚠。

## 驗證狀態

2026-12-17，macOS、agy 1.5.32、Claude Code 2.1.351：

- **真實 agy**：修 bug 並跑測試、`--scope`、越權寫入與連網、讀取 `.env` 與 git 歷史、背景程序清理、`--worktree` 與續接寫入任務、260 KB 的審查、研究、取消後無殘留程序、停止前審查。
- **真實 Claude Code**：`/agy` 與 `/agy:agy` 自然語言。
- **只用模擬的 agy 測試**：transfer、逾時、額度用完、API Key 與代理伺服器。
- **尚未驗證**：Linux、subagent 委派、`--background` 的完成通知、透過 marketplace 安裝、長時間的大型任務。

## 授權

Apache-2.0。基礎模組取自 qwen-plugin-cc；指令設計受 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 啟發，未複製其程式碼。
