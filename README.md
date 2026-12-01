# 卷證 AI 工作台

一個可直接放在 **GitHub Pages** 的純靜態網頁，搭配你自己電腦上的 **n8n**，提供兩個功能：

1. **卷證 PDF 自動書籤**：上傳法院／檢察署卷宗 PDF（可多檔），由 Claude 判斷每份文件的起始頁與名稱，自動寫入書籤後下載；下載完立即從記憶體清除。
2. **法律問答**：台灣法律問題的對話式問答（可選擇啟用網路搜尋）。

Claude API 金鑰**只存在你本機的 n8n** 裡，網頁本身不碰金鑰；PDF 檔案**只在瀏覽器裡處理**，不會上傳到任何伺服器，送到 n8n 的只有每頁的文字或縮圖。

```
┌──────────────────────┐      JSON（頁面文字／縮圖、問題）      ┌──────────────────┐      ┌────────────────┐
│ 瀏覽器                │ ───────────────────────────────────▶ │ 你的 n8n（本機）   │ ───▶ │ Claude API     │
│ GitHub Pages 靜態網頁  │                                      │ Webhook → Code → │      │ （金鑰在 n8n）  │
│ pdf.js 讀頁、pdf-lib 寫書籤 │ ◀─────────────────────────────── │ HTTP Request     │ ◀─── │                │
└──────────────────────┘      JSON（書籤清單、回答）             └──────────────────┘      └────────────────┘
        │
        ▼ 在瀏覽器內把書籤寫回原檔 → 下載 → 立即釋放記憶體
```

---

## 目錄

- [功能說明](#功能說明)
- [快速開始](#快速開始)
  - [步驟 1：把網頁放上 GitHub Pages](#步驟-1把網頁放上-github-pages)
  - [步驟 2：設定 n8n](#步驟-2設定-n8n)
  - [步驟 3：讓瀏覽器連得到你的 n8n](#步驟-3讓瀏覽器連得到你的-n8n)
  - [步驟 4：在網頁填入連線設定](#步驟-4在網頁填入連線設定)
- [使用方式](#使用方式)
- [隱私與安全](#隱私與安全)
- [費用與模型選擇](#費用與模型選擇)
- [本機測試（不需要 n8n）](#本機測試不需要-n8n)
- [疑難排解](#疑難排解)
- [專案結構](#專案結構)
- [API 介面（給想自己改 n8n 的人）](#api-介面給想自己改-n8n-的人)

---

## 功能說明

### 📑 PDF 自動書籤

| 步驟 | 在哪裡執行 | 說明 |
|---|---|---|
| 讀取頁面 | 瀏覽器（pdf.js） | 有文字層的頁面取文字；掃描頁渲染成 JPEG 縮圖（預設長邊 1400 px）。 |
| 分批辨識 | n8n → Claude | 每批預設 15 頁，附上前一批的最後 1 頁當上下文，避免把同一份文件切成兩個書籤。Claude 以 JSON Schema 結構化輸出 `{page, title, level}`。 |
| 合併 | 瀏覽器 | 合併各批結果、去除批次邊界的重複、排序。 |
| 預覽／修改 | 瀏覽器 | 可關閉「自動下載」改為先預覽，手動改標題、頁碼、層級、增刪列。 |
| 寫入書籤 | 瀏覽器（pdf-lib） | 以 PDF Outline 標準寫入原始檔案（不重新壓縮、不動內容），支援三層巢狀、中文標題。 |
| 清除 | 瀏覽器 | 下載觸發後立即釋放檔案位元組；n8n 工作流設定為不保存執行資料。 |

書籤命名規則（可在 n8n「組裝請求」節點的 system prompt 中調整）：
`文件種類－關鍵識別資訊（民國日期）`，例如 `警詢筆錄－王○○（113.03.05）`、`起訴書－北檢 113 年度偵字第 1234 號`；附件、附表、照片放第 2 層。

### 💬 法律問答

- 預設 system prompt 以執業律師為對象：先列爭點，再依法條、實務見解（附字號）、涵攝、結論的順序作答，對不確定的字號標示「待查證」。
- 對話歷史只存在該分頁的記憶體中，送出時只帶最近 24 則。
- 可在 n8n 啟用 Claude 的 `web_search` 工具，回答會附上來源連結。

---

## 快速開始

### 步驟 1：把網頁放上 GitHub Pages

1. 在 GitHub 建立新的 repository（免費帳號要使用 GitHub Pages 需為 **Public**；這個專案裡沒有任何金鑰或個資，公開沒問題）。
2. 把本專案全部檔案推上去（`index.html` 必須在根目錄）：

   ```bash
   git init
   git add .
   git commit -m "卷證 AI 工作台"
   git branch -M main
   git remote add origin https://github.com/你的帳號/你的repo.git
   git push -u origin main
   ```

3. 到 repo 的 **Settings → Pages → Build and deployment**，Source 選 **Deploy from a branch**，Branch 選 `main` / `/ (root)`，儲存。
4. 一兩分鐘後網頁會出現在 `https://你的帳號.github.io/你的repo/`。

> 也可以不經 GitHub，直接在本機用任何靜態伺服器開啟（見[本機測試](#本機測試不需要-n8n)）。

### 步驟 2：設定 n8n

1. **建立 Anthropic 憑證**：n8n 左側 **Credentials → Add credential → Anthropic**，貼上你的 Claude API key。金鑰只會存在 n8n 的加密資料庫。
2. **匯入兩個工作流**：**Workflows → ⋯ → Import from File**，分別匯入
   - `n8n/pdf-bookmark-workflow.json`
   - `n8n/legal-qa-workflow.json`
3. 在每個工作流中：
   - 打開 **「設定」** 節點，把 `accessToken` 從 `change-me` 改成一組你自己的長密碼（網頁要填同一組）。其他欄位：

     | 欄位 | 預設 | 說明 |
     |---|---|---|
     | `model` | `claude-opus-5-5` | 可改 `claude-sonnet-5-5`（較便宜）或 `claude-haiku-5-5`（最便宜，辨識品質較低）。 |
     | `effort` | `medium` | `low` / `medium` / `high`，越高越仔細、越慢、越貴。 |
     | `maxTokens` | 8000 / 16000 | 輸出上限。 |
     | `enableFallbacks` | `true` | 啟用 Anthropic 伺服器端的拒答備援（內容被安全分類器拒絕時自動改用其他模型重試）。若你的模型不支援此參數而出現 400 錯誤，改為 `false`。 |
     | `enableWebSearch`（問答） | `false` | 改 `true` 讓 Claude 可以上網查法規與判決。 |
     | `systemPromptExtra`（問答） | 空 | 想追加給模型的指示，例如事務所慣用格式。 |

   - 打開 **「呼叫 Claude API」** 節點，在 *Credential to connect with* 選擇剛才建立的 Anthropic 憑證。
   - 打開 **「Webhook」** 節點 → **Options → Allowed Origins (CORS)**，把 `*` 改成你的 GitHub Pages 網址，例如 `https://你的帳號.github.io`（這樣只有你的網頁能呼叫）。
4. 右上角把工作流 **Activate**（切換成啟用）。啟用後 Webhook 的正式網址是：
   - `http://localhost:5678/webhook/pdf-bookmark`
   - `http://localhost:5678/webhook/legal-qa`

   （`/webhook-test/...` 是「Test workflow」按鈕用的一次性網址，不要拿來給網頁用。）

> 工作流已預設 **不保存成功／失敗的執行資料**（Settings → Save successful executions = Do not save），卷證內容不會留在 n8n 的資料庫中。

### 步驟 3：讓瀏覽器連得到你的 n8n

網頁是從 GitHub（`https://`）載入，卻要呼叫你電腦上的 n8n，有三種做法，擇一即可：

| 方式 | 適用情境 | 作法 |
|---|---|---|
| **A. 直接用 `http://localhost:5678`** | 網頁和 n8n 在同一台電腦 | 網頁設定填 `http://localhost:5678`。Chrome／Edge 會跳出「允許存取本機網路」的提示，按允許即可；Firefox 通常可直接使用；Safari 可能擋下，請改用 B 或 C。 |
| **B. 用 Cloudflare Tunnel（或 ngrok、Tailscale Funnel）給 n8n 一個 https 網址** | 想在其他裝置（筆電、iPad）使用 | 以 Cloudflare Tunnel 為例：`cloudflared tunnel --url http://localhost:5678`，把產生的 `https://xxx.trycloudflare.com` 填進網頁。建議再加 Cloudflare Access 做登入保護。注意免費 Tunnel 單一請求上限 100 秒，請把「每批頁數」調到 8–10。 |
| **C. 網頁也在本機開** | 最單純、沒有跨來源問題 | 在專案資料夾執行 `python3 -m http.server 8080`（或 `npx serve`），打開 `http://localhost:8080`，n8n 網址填 `http://localhost:5678`。 |

### 步驟 4：在網頁填入連線設定

打開網頁 → 右上角 **⚙️ 設定**：

- **n8n 網址**：`http://localhost:5678` 或你的 Tunnel 網址
- **Webhook 路徑**：保持 `webhook/pdf-bookmark`、`webhook/legal-qa`
- **存取密碼**：與 n8n「設定」節點的 `accessToken` 相同
- 按 **🔌 測試連線**，兩項都顯示 ✅ 就完成了。

這些設定只存在你瀏覽器的 localStorage。

---

## 使用方式

### PDF 自動書籤

1. 拖放或選擇一個或多個卷證 PDF。
2. （選填）在「補充提示」告訴 AI 這是什麼卷、希望怎麼分層。
3. 按 **▶ 全部開始**。檔案會依序處理；每個檔案內部的批次會平行送出（預設 2 批）。
4. 勾選「完成後自動下載並清除」時，完成後會直接下載 `原檔名_書籤.pdf` 並清除記憶體；取消勾選則先顯示書籤表格，可修改後再按 **⬇ 寫入書籤並下載**。
5. 卡片上會顯示頁數、書籤數、請求次數與 token 用量。

### 法律問答

切到 **💬 法律問答** 分頁，輸入問題，Enter 送出。**🧹 新對話** 會清掉歷史。若 n8n 已啟用網路搜尋，勾選「允許網路搜尋」後回答會附來源連結。

---

## 隱私與安全

- **PDF 不離開瀏覽器**：原始檔案與輸出檔都只存在記憶體；送到 n8n 的是每頁文字或 JPEG 縮圖，n8n 再轉送給 Anthropic。下載觸發後位元組立即釋放，關閉分頁即一切消失。
- **n8n 不留存**：工作流設定為不保存執行資料。如需除錯可暫時在工作流 Settings 打開，用完記得關掉。
- **Anthropic 端**：API 請求受 Anthropic 的 API 資料政策規範（預設不以 API 資料訓練模型，保留期限依你的帳戶設定）。若卷證含高度敏感資訊，請自行評估是否符合你的保密義務。
- **存取控制**：知道 Webhook 網址與存取密碼的人就能花你的額度。請使用長密碼、把 CORS 限制在你的網址、Tunnel 前加上 Cloudflare Access 之類的登入保護，並定期更換密碼。
- **網頁本身**：純靜態、無後端、無追蹤，不含任何金鑰。

---

## 費用與模型選擇

每頁的 token 用量概估（實際依內容而定）：

| 頁面類型 | 送出內容 | 約略輸入 token |
|---|---|---|
| 有文字層 | 文字 | 500–1,500 |
| 掃描影像 | JPEG 縮圖（長邊 1400 px） | 1,500–2,000 |

以 100 頁掃描卷、`claude-opus-5-5`（輸入 US$4／百萬 token）估算，輸入約 15–20 萬 token，約 US$0.6–0.8；改用 `claude-sonnet-5-5` 約一半。價格請以 [Anthropic 官方定價](https://www.anthropic.com/pricing) 為準。

- 想省錢：縮圖長邊改 1000 px、`effort` 改 `low`、模型改 Sonnet。
- 想更準：縮圖長邊 1800 px、`effort` 改 `high`、頁面模式改「一律縮圖」（版面與印章資訊最完整）。

---

## 本機測試（不需要 n8n）

`dev/mock-n8n.mjs` 是一個小型 Node 伺服器，會同時提供網頁與兩個 Webhook，並**直接執行與 n8n 工作流相同的 Code 節點程式碼**：

```bash
node dev/mock-n8n.mjs
```

打開 `http://localhost:5678/`，設定頁填 n8n 網址 `http://localhost:5678`、存取密碼 `test-token`。沒有金鑰時回傳假書籤與假回答，用來確認整個流程；設定環境變數後就會真的呼叫 Claude：

```bash
ANTHROPIC_API_KEY=sk-ant-... node dev/mock-n8n.mjs
```

需要 Node.js 18 以上。

---

## 疑難排解

| 症狀 | 原因與解法 |
|---|---|
| 測試連線顯示「無法連線到 n8n」 | n8n 沒開、工作流沒 Activate、網址打錯，或 CORS 未允許你的網頁來源（Webhook 節點 → Options → Allowed Origins）。瀏覽器 Console 會寫明是哪一種。 |
| 401 存取密碼錯誤 | 網頁的存取密碼與 n8n「設定」節點的 `accessToken` 不同。 |
| 500「n8n 尚未設定」 | `accessToken` 還是 `change-me`。 |
| 502 Claude API 錯誤：authentication | HTTP Request 節點沒選憑證，或金鑰無效。 |
| 502 Claude API 錯誤：400 ... fallbacks | 所選模型不支援伺服器端備援，把 `enableFallbacks` 改 `false`。 |
| 413 或 n8n 回 "Request Entity Too Large" | 單批資料太大。把每批頁數調小、縮圖長邊調低，或在 n8n 設 `N8N_PAYLOAD_SIZE_MAX=64`（MB）。 |
| 經 Cloudflare Tunnel 時請求逾時 | 免費 Tunnel 有 100 秒限制，每批頁數調到 8–10。 |
| 掃描卷辨識不到任何書籤 | 影像太模糊或縮圖太小；提高縮圖長邊，或在補充提示描述卷宗內容。 |
| 書籤在某些閱讀器看不到 | 本工具寫入的是標準 PDF Outline，Acrobat、Chrome、Edge、macOS 預覽程式都支援；請確認開啟的是 `_書籤.pdf` 這個新檔。 |
| 頁數很多的 PDF 處理很慢 | 掃描頁要在瀏覽器渲染，每頁約 0.2–0.5 秒；可提高「同時批次數」加快 AI 階段，或分卷處理。 |

---

## 專案結構

```
.
├── index.html                  網頁入口（單頁、兩個分頁）
├── assets/
│   ├── app.js                  介面邏輯：設定、檔案佇列、預覽、問答
│   ├── pdf-bookmark.js         瀏覽器端流程：pdf.js 讀頁 → 分批送 n8n → 合併 → pdf-lib 寫入
│   ├── pdf-outline.js          以 pdf-lib 低階 API 寫 PDF Outline（支援巢狀、中文）
│   └── style.css
├── n8n/
│   ├── pdf-bookmark-workflow.json   匯入 n8n 的書籤工作流
│   └── legal-qa-workflow.json       匯入 n8n 的問答工作流
├── dev/
│   ├── build-workflows.mjs     產生上面兩個 JSON（Code 節點程式碼集中在這裡維護）
│   └── mock-n8n.mjs            本機測試伺服器（可選）
├── vendor/                     pdf.js 6、pdf-lib 1.17、marked、DOMPurify（已內附，離線可用）
└── .nojekyll                   讓 GitHub Pages 原樣提供所有檔案
```

n8n 工作流的節點：`Webhook → 設定 → 組裝請求(Code) → 需要呼叫 Claude？(IF) → 呼叫 Claude API(HTTP Request) → 整理回應(Code) → 回傳結果(Respond to Webhook)`。想改 prompt 或參數，直接在 n8n 介面改即可；若要改程式碼並重新產生 JSON，修改 `dev/build-workflows.mjs` 後執行 `node dev/build-workflows.mjs`。

---

## API 介面（給想自己改 n8n 的人）

兩個 Webhook 都是 `POST` JSON，皆支援 `{ "token": "...", "ping": true }` 測試連線，回 `{ "ok": true, "pong": true }`。

**`/webhook/pdf-bookmark`**

```jsonc
// 請求
{
  "token": "存取密碼",
  "file_name": "113偵1234.pdf",
  "total_pages": 240,
  "batch": { "index": 2, "start_page": 31, "end_page": 45, "context_pages": 1 },
  "previous_bookmarks": [{ "page": 27, "title": "偵訊筆錄－王○○（113.04.10）", "level": 1 }],
  "hints": "使用者補充說明",
  "pages": [
    { "page": 30, "kind": "text",  "text": "…", "context": true },
    { "page": 31, "kind": "text",  "text": "…" },
    { "page": 32, "kind": "image", "media_type": "image/jpeg", "data": "<base64>", "text": "（OCR 文字，選填）" }
  ]
}
// 回應
{ "ok": true, "bookmarks": [{ "page": 31, "title": "…", "level": 1 }], "usage": { "input_tokens": 1, "output_tokens": 1 }, "model": "…", "truncated": false }
// 錯誤
{ "ok": false, "status": 401, "error": "存取密碼錯誤" }
```

**`/webhook/legal-qa`**

```jsonc
// 請求
{ "token": "存取密碼", "messages": [{ "role": "user", "content": "…" }, { "role": "assistant", "content": "…" }], "options": { "web_search": true } }
// 回應
{ "ok": true, "answer": "Markdown 文字", "sources": [{ "title": "…", "url": "…" }], "usage": { … }, "model": "…" }
```

---

## 授權

本專案程式碼以 MIT 授權釋出。內附的第三方函式庫授權見 `vendor/` 內的 LICENSE 檔案（pdf.js：Apache-2.0；pdf-lib、marked、DOMPurify：MIT／Apache-2.0 雙授權）。
