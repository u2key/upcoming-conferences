# Upcoming Conferences

学会の締め切り情報（応募/抄録/原稿・開催日など）を管理する軽量な Node.js ウェブアプリケーションです。個人・研究室で使えるように設計されており、管理者・編集者の権限分離、非表示（終了）管理、操作ログ、外部連携用のデータエクスポート機能などを備えます。

この README は開発版の変更（UI・API・DB 拡張、メール通知、エクスポート機能、埋め込み/クッキー設定など）を含めた手順と仕様をまとめたものです。

## 主要機能（要点）

- 国内（domestic）／国際（international）の学会一覧表示
- 承認済みユーザによる学会の追加・修正（非表示・再表示・恒久削除は管理者のみ）
- アカウント申請 → 管理者承認（承認/パスワードリセット時にメール送信）
- 編集者は学会の追加・修正のみ可能（非表示レコードは API で読み取り可、変更操作は不可）
- LAN内ログイン: LAN内サーバに置いた署名用コード（PHP または Node.js）で、LAN内の端末がパスワードなしで編集者としてログイン（管理コンソールで発行・無効化。12時間で自動ログアウト）
- ダークモード（OS 設定に追従、ヘッダーで切り替え可能）
- 学会の分野（複数可）。分野はタグごとに共通で、フォームにタグを入力すると自動で反映され、保存すると同じタグの全レコードが更新される。一覧（折りたたみ式。開閉はブラウザごとに記憶）のチェックボックスで表示を絞り込み。ログイン中は一覧の「改名」から分野名を変更でき、非表示を含む全レコードに反映。重複・類似する分野の統合や不要な分野の廃止を、毎日の確認でAIが提案（適用すると非表示を含む全レコードに反映し、各レコードを操作ログに記録）。iframe 用に `?areas=機械学習,ネットワーク&theme=dark` で初期状態を指定可能（iframe 内の既定はライト表示）
- 更新の提案（ログイン時。AIに読み取らせる操作と手動の確認は管理者のみ、届いた提案の確認・反映は編集者も可）: CFPメールなどの文章を貼り付けるとAI（Gemini または Claude）が学会情報を読み取り、変更点を提案。6時間ごとに未開催の学会のサイト（登録URLと、そこからリンクされた Call for Papers・Important Dates などのページ）を毎回すべてAIで読み、日程の変更があれば提案。毎日1回、前回のURLの年を1つ進めたページが見つかれば次回開催を提案。URLに年がなく毎年同じページを書き換える学会は、前回のページを読み直し、見出しなどに「RAW 2027」のように略称と翌年（隔年なら翌々年）が並んでいれば、同じURLで次回開催を提案。URLがまるごと変わった学会は、Web検索（Tavily、または Gemini の Google 検索）で次回の公式サイトを探させ、サーバがそのページを開いて学会名と開催年が書かれていると確かめたものだけを提案（毎日の確認のたびに全シリーズ）。提案は確認してから反映する。開始日（なければ終了日）が過ぎた新しい学会は提案せず、確認待ちの間に過ぎたものは自動で取り下げる。次回開催のページから読んだ日程が前回のものなら使わない。学会一覧・締切まとめサイト（WikiCFP、Conference Radar など）は検索結果から除く
- 学会はタグ（tag）で識別。タグ単位で「全レコードが非表示」の場合に通知を表示
- サーバ側で SameSite=None; Secure 指定のクロスサイト cookie を有効化可能（iframe 埋め込み対応）
- 生データ出力 API: `/api/conferences/export`（JSON/NDJSON, CORS 対応）
- カレンダー配信: `/api/conferences/calendar.ics`（iCalendar。Google カレンダーなどで購読可能）
- Socket.io によるリアルタイム更新（ログイン中のページには、更新の提案の追加・反映・却下とサイト確認の開始・終了も届き、件数と一覧が再読み込みなしで変わる）、SQLite3 による永続化、操作ログ（90日）

---

## 必要環境

- Node.js 20 以上
- npm
- SQLite3（ローカルで動作するので別途 DB サーバは不要）

---

## セットアップ（ローカル / 本番）

1. リポジトリを取得

```bash
git clone <repository-url>
cd upcoming-conferences
```

2. 環境設定

```
cp .env.example .env
# .env を編集して以下を設定
```

主な環境変数（.env）
- PORT=33330
- NODE_ENV=development|production
- SESSION_SECRET=（必須、本番では長いランダム文字列）
- DB_PATH=./data/conferences.db
- APP_BASE_URL=https://your.domain.example

SMTP / メール関連
- SMTP_HOST=（例：smtp.resend.com）
- SMTP_PORT=587
- SMTP_SECURE=false
- SMTP_USER=apikey
- SMTP_PASS=<RESEND_API_KEY>
- MAIL_FROM=no-reply@your.domain

クロスサイト cookie（iframe 埋め込み時）
- CROSS_SITE_COOKIES=true   # SameSite=None; Secure を付与（secure=true も有効化）
- COOKIE_PARTITIONED=true   # オプション: Partitioned 属性を Set-Cookie に付与（実験的）

更新の提案（AIによる読み取り・サイトの確認）
- GEMINI_API_KEY=（文章の読み取りとサイトの変更確認に必要。未設定ならその2つは無効で、次回URLの確認だけ動く）
- GEMINI_MODEL=gemini-4-hydrogen（文章の読み取りに使うモデル。無料枠で使えるもの。混み合って使えないときは gemini-3.8-flash も同じ枠で使える。Pro 系はキーのプロジェクトに Cloud Billing が必要。使えるモデルと残りの回数は https://ai.dev/rate-limit で確認できる）
- GEMINI_FALLBACK_MODELS / GEMINI_WATCH_FALLBACK_MODELS（カンマ区切り。モデルが利用上限・混雑・未提供のとき、この順に自動で切り替える。上限に達したモデルは Google が示す時間だけ使わない。空にすると切り替えない）
- GEMINI_WATCH_MODEL=gemini-3.5-flash-lite（毎日のサイト確認に使うモデル。無料枠はモデルごとなので、枠の大きい Flash-Lite を分けて使い、手動の読み取りの枠を残す）
- GEMINI_API_VERSION=v1beta（プレビュー版のモデルは v1beta にのみある。使えるモデルの一覧: `curl -H "x-goog-api-key: キー" https://generativelanguage.googleapis.com/v1beta/models`）
- Claude を使う場合: ANTHROPIC_API_KEY=、CLAUDE_MODEL=claude-opus-5-5、LLM_EFFORT=medium（両方のキーがあるときは LLM_PROVIDER=gemini|anthropic で選択）
- Gemini API の無料枠（キーのプロジェクトに Cloud Billing がない場合）では、送った内容を Google が製品改善に使い、人が読むことがあります。サーバは送る前にメールアドレスとラベル付きの電話番号を伏せます
- WATCH_ENABLED=true / WATCH_INTERVAL_HOURS=6（学会サイトとCFPページの確認間隔）/ WATCH_HOUR=4（次回開催URLの確認は毎日この時刻以降に1回、TIMEZONE 基準）
- 既定では毎回の確認で全ページをAIで読み、未登録の全シリーズを検索する。次の設定で制限を戻せる（0・未設定は制限なし）
- WATCH_MAX_PAGES=0 / WATCH_DELAY_MS=2000（1回に確認するページ数の上限と、アクセスの間隔）
- WATCH_MAX_AI_CALLS=0 / WATCH_AI_DELAY_MS=5000（1回の確認で AI を呼ぶ回数の上限と、呼び出しの間隔。上限を超えた分は次回以降に、前回読んだのが古いページから読む）
- WATCH_SKIP_UNCHANGED=false（true にすると、前回から内容が変わっていないページは AI に読ませない）
- TAVILY_API_KEY=（次回開催のWeb検索に Tavily を使う。無料プランは月1,000回、カード不要。検索1回で1クレジット。設定すると Gemini の Google 検索より優先し、検索結果から AI が公式サイトを選ぶ。Claude でも使える）/ WEB_SEARCH_PROVIDER=（tavily / gemini / none。空なら Tavily のキーがあれば tavily、なければ gemini）
- WATCH_MAX_SEARCHES=0 / WATCH_SEARCH_AGAIN_DAYS=0（1回の確認でWeb検索するシリーズ数の上限と、同じシリーズを再び検索するまでの日数。手動実行は日数を待たない。Tavily の無料枠は月1,000回なので、未登録が33シリーズを超えると毎日全件では月末に足りなくなる。足りなくなると検索だけ止まり、ほかは続く。Gemini の Google 検索は通常の呼び出しとは別の利用枠で、無料枠では使えない。検索が使えなくても読み取りとタグ付けは続く）

タイムゾーン
- TIMEZONE=Asia/Tokyo   # サイト確認の時刻（WATCH_HOUR、6時間ごとの区切り）の基準。以前の NOTIFICATION_TIMEZONE も読む

備考: SMTP_* を未設定にすると開発用にメールは console.log に出力されます。

3. 依存インストール・DB 初期化

```bash
npm install
npm run init-db   # DB ファイル作成とデフォルト管理者ユーザの作成
```

4. 起動

```bash
npm start     # production 用
npm run dev   # 開発用（自動再起動）
```

管理者初期アカウント（init-db 実行後）:
- ユーザ名: root
- パスワード: toor
（本番では必ず変更してください）

---

## デプロイ時の注意点

- CROSS_SITE_COOKIES=true を使う場合、ブラウザは Secure クッキーを要求するためサーバは HTTPS（TLS）で動作している必要があります。
- リバースプロキシ（例: nginx）で TLS 終端を行う場合、Express の trust proxy を有効にしておき、X-Forwarded-Proto ヘッダが正しく渡るように設定してください。server.js は既に `app.set('trust proxy', 1)` を設定しています。

nginx の例（TLS 終端、X-Forwarded-Proto 転送）:

```
server {
  listen 443 ssl;
  server_name confs.example.com;
  ssl_certificate ...;
  ssl_certificate_key ...;

  location / {
    proxy_pass http://127.0.0.1:33330;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

systemd のユニットは README の以前の例を参照してください。

---

## データベース変更点（このブランチでの主な追加）

- conferences テーブルに以下の列を追加済み:
  - website TEXT NOT NULL DEFAULT ''
  - tag TEXT NOT NULL DEFAULT ''
  - areas TEXT NOT NULL DEFAULT ''（分野。カンマ区切りで保存し、API では配列 `areas` で返す）
- マイグレーション: 起動時に既存 DB に対して `ALTER TABLE ADD COLUMN` を実行する処理を実装済み（database.js）。

---

## API ドキュメント（主な追加・変更）

### 新規: 生データエクスポート

GET /api/conferences/export
- 説明: 他アプリケーション向けに学会データを生データで取得するためのエンドポイント。CORS を許可しているためブラウザやサーバから直接取得できます。利用者向けの説明は `/api.html` にあります。
- クエリパラメータ:
  - type=domestic|international
  - tag=TAG  （タグで絞り込み、完全一致）
  - upcoming=1  （終了した学会を除外。終了日が未設定の学会は残る）
  - since=ISO8601  （updatedAt >= since でフィルタ。解釈できない値は 400）
  - fields=comma,separated (例: fields=id,name,website) — 返却フィールドの絞り込み
  - format=json|ndjson (ndjson は行区切りの JSON、stream 処理に便利)
  - includeHidden=1 （認証ユーザのみ有効。非表示レコードを含める）
- ヘッダ: Access-Control-Allow-Origin: * を返します。
- キャッシュ: Cache-Control: public, max-age=60（includeHidden 指定時は private, no-store）

例:
- 全件 JSON: curl -s 'https://confs.example.com/api/conferences/export'
- tag と fields 指定: curl -s "'https://confs.example.com/api/conferences/export?tag=AICAS&fields=id,name,tag,website'"
- NDJSON: curl -s 'https://confs.example.com/api/conferences/export?format=ndjson'

### 新規: カレンダー配信

GET /api/conferences/calendar.ics
- 説明: 締切と開催期間を iCalendar 形式で配信します。Google カレンダーなどの「URL で追加」で購読できます（Google からの取得にはサーバが HTTPS で公開されている必要があります）。非表示の学会は含みません。一覧ページの「カレンダーに追加」から URL を作れます。
- クエリパラメータ:
  - type=domestic|international
  - include=deadlines|dates  （省略時は両方）
- 同じ日の締切は 1 つの予定にまとめます。予定の UID は固定なので、更新しても重複しません。
- キャッシュ: Cache-Control: public, max-age=300

### 既存の主な API（要約）

学会情報の読み取り（GET）はログイン不要で、CORS により他のサイトからも呼び出せます（非表示の学会は含まない）。データの変更にはログインが必要です。ユーザ情報・操作ログ・申請は管理者のみ読み取れます。

- GET `/api/conferences` — 公開リスト（`?type=&includeHidden=1` をサポート; includeHidden は認証ユーザのみ）
- GET `/api/conferences/:id` — 単一取得（非表示は未認証時 404）
- GET `/api/conferences/tags` — 使用中のタグと分野・件数（非表示のレコードはログイン時のみ含む）
- POST `/api/conferences` — 追加（認証）。`areas` を省略すると同じタグの分野を引き継ぐ
- PUT `/api/conferences/:id` — 更新（認証）。`areas` を指定すると同じタグの全レコードに反映（各レコードを操作ログに記録）
- POST `/api/conferences/areas/rename` — 分野の改名（認証）。`{ "from": "ML", "to": "機械学習" }`。非表示を含む全レコードに反映し、各レコードを操作ログに記録。`to` が使用中の分野なら 409（`"merge": true` を付けると統合）
- POST `/api/conferences/:id/hide` — 非表示（管理者のみ）
- POST `/api/conferences/:id/unhide` — 再表示（管理者のみ）
- DELETE `/api/conferences/:id` — 恒久削除（管理者のみ。操作ログに記録、ロールバック不可）
- DELETE `/api/conferences/by-tag/:tag` — タグ単位の一括恒久削除（管理者のみ。全レコードが非表示または終了済みのタグに限る。表示中のレコードがあれば 409。各レコードを操作ログに記録）


更新の提案（すべてログインが必要）:
- GET `/api/suggestions` — 確認待ちの提案
- POST `/api/suggestions/from-text` — 文章（`{ "text": "..." }`、3万文字まで）から提案を作る（管理者のみ）。1人1時間30回まで
- POST `/api/suggestions/:id/apply` — 提案どおりに反映（通常の追加・更新として操作ログに残る）
- POST `/api/suggestions/:id/dismiss` — 却下（同じ提案は再び作られない）
- POST `/api/suggestions/tagging` — 分野が未設定のシリーズと、タグのない学会について、AI に分野・タグを提案させる（管理者のみ。結果は GET `/api/suggestions/jobs/:jobId`）。却下した提案も、ボタンを押せば再び提案されうる。毎日のサイト確認でも新しい対象があれば尋ねる（同じ対象は30日間自動では尋ねない）
- POST `/api/suggestions/area-changes` — 使用中の分野を AI に見直させ、統合（2つ以上の分野を1つに）と廃止を提案させる（管理者のみ。結果は GET `/api/suggestions/jobs/:jobId`）。分野がなくなる学会が出る廃止は提案しない。毎日の確認では、分野の顔ぶれが変わったとき、または前回から30日たったときに自動で尋ね、却下した統廃合は再び提案しない（ボタンを押したときは再び提案されうる）。適用すると分野名が変わるため、`?areas=` に古い分野名を指定した iframe の URL は書き換えが必要
- POST `/api/suggestions/check` — 確認を今すぐ実行（管理者のみ）。`{ "what": "pages" }` で6時間ごとのサイト確認、`{ "what": "daily" }` で毎日の確認（次回開催URL・Google検索・タグと分野の提案・分野の統廃合の提案）、省略で両方。手動実行では14日・30日の間隔を待たずに尋ねる

サイトの確認について:
- 外部サイトへのアクセスは `robots.txt` に従い、間隔をあけて行います（User-Agent: `UpcomingConferencesBot`）。
- サーバから内部ネットワーク（プライベート・ループバック・リンクローカルなどのアドレス）へは接続しません。リダイレクト先も含め、名前解決後のアドレスで確認します。
- 貼り付けた文章と学会ページの本文は AI の API（Google または Anthropic）に送られます。AI の出力は日付・URL などをサーバで検証し、提案として保存するだけで、学会情報を直接は変更しません。

LAN内ログイン（署名方式）:
- 管理コンソールの「LAN内ログイン」で、編集者アカウント・LAN内サーバの種類（PHP 7.2以上+sodium / Node.js 16以上）・設置先URL・署名を許可する接続元（任意）を指定してコードを発行・ダウンロードし、LAN内サーバに設置します。
- コードには発行ごとに新しく作る Ed25519 の秘密鍵が入り、このサーバには公開鍵だけを保存します。
- ログイン時はブラウザがこのサーバから 1 回限り・60 秒有効・セッションに結び付いたチャレンジを受け取り、LAN内サーバが署名し、その署名をこのサーバが検証します。CORS はコードが自分で許可します（このサイトのオリジンのみ）。
- 管理者アカウントは指定できません。再発行・無効化・対象アカウントへの管理者権限付与で、ログイン中の端末もログアウトされます。LAN内ログインのセッションは 12 時間です。
- 一度「LAN内の端末としてログイン」でログインした端末（ブラウザ）は、以後ページを開いたときに未ログインなら自動でログインします（最大 2.5 秒試し、LAN外では何も表示せず未ログインのまま）。それ以外のブラウザは LAN内サーバへ一切アクセスしません。ログアウトしたタブでは自動ログインせず、ログイン画面の「この端末の自動ログインをやめる」で端末の設定を解除できます。iframe 内とログイン・申請画面では自動ログインしません。
- 自動ログイン中はヘッダーに「自動ログイン」と表示し、ログアウトの代わりに「ログイン」ボタンを置きます。ユーザ名とパスワードでログインすると、そのアカウントに切り替わります（パスワードでのログイン時は毎回セッションを作り直します）。
- LAN内サーバに届く人・機器なら誰でもログインできる前提の仕組みです。コードが漏れた場合はどこからでもログインできるため、再発行してください。
- GET `/api/auth/lan-login`（公開）、POST `/api/auth/lan-login/challenge`、POST `/api/auth/lan-login`、管理者用に GET/POST/DELETE `/api/admin/lan-login` と PUT `/api/admin/lan-login/url`

認証・権限の注意:
- 編集者が行える変更は追加（POST）と修正（PUT）のみ
- 非表示・再表示・恒久削除は管理者のみ（サーバ側で検証）
- includeHidden の読み取りは認証ユーザのみ許可

---

## メール通知（Resend の利用例）

このプロジェクトはメール送信に nodemailer を使用しており、`.env` の SMTP_* を設定すると実際の SMTP サーバ経由で送信されます。開発時は未設定のままだと console.log に出力されます。

今回の検証では無料の Resend サービス（https://resend.com）を使いました。Resend は SMTP と API の両方を提供しており、SMTP を使う場合の設定例は以下の通りです。

- SMTP_HOST=smtp.resend.com
- SMTP_PORT=587
- SMTP_SECURE=false
- SMTP_USER=apikey
- SMTP_PASS=<RESEND_API_KEY>
- MAIL_FROM=no-reply@your.domain

参考: Resend 公式ページ — https://resend.com

注意: Resend のアカウント作成後に API キー（SMTP 用パスワード）が発行されるので、それを SMTP_PASS に設定してください。SMTP_USER は `apikey`（Resend の慣例）にしてください。

---

## フロントエンドの変更点（概要）

- public/js/conferences.js
  - tag と website の表示/編集対応
  - 埋め込み（iframe）時に target=_blank が効かない場合のフォールバック（window.open / top.location）を実装
  - 表幅に応じた stacked-table レイアウト切替
  - 非表示学会を一覧表示するモーダル（管理者向け）と複製機能

- public/index.html / public/css/style.css
  - モーダル・通知バナー・レスポンシブスタイルの追加

---

## セキュリティ・運用上の留意点

- CROSS_SITE_COOKIES=true にしたら必ず TLS を有効にしてください。クロスサイトクッキーは Secure 属性が必須です。
- 埋め込み先ページ（iframe 親）がポリシーや sandbox 属性でポップアップを禁止していると新規タブを開けません。親側に postMessage ハンドラを用意する連携が最も確実です。
- 恒久削除（DELETE）は管理者のみ可能です。操作ログに削除前のスナップショットを記録します（保持期間 90 日）。削除された学会は、その学会のどの操作ログからもロールバックできません。

---

## テスト

```bash
npm test
```

テストはユニット/統合の簡易セットを含みます。変更を加えたらまず `npm test` を実行してください。

---

## 変更履歴（要約）

- DB: conferences テーブルに website, tag を追加。起動時自動マイグレーション対応
- API: /api/conferences/export を追加（JSON/NDJSON, CORS, fields/since/tag 等のフィルタ）
- サーバ: クロスサイトクッキー（SameSite=None; Secure）と Partitioned 属性オプションを追加
- サービス: 管理者へアカウント申請通知メールを送る実装を追加（Resend での検証済み）
- フロント: tag 表示・非表示管理モーダル・埋め込みフォールバック・レスポンシブ改善
- 権限: 編集者の変更操作を追加・修正のみに制限（非表示・再表示・恒久削除は管理者のみ）
- 操作ログ: 恒久削除を記録。削除済み学会のロールバックを拒否（既存 DB の operation_logs は起動時に自動移行）

---

## 追加で検討すべき改善

- エクスポート API にAPIキー認証やページング、gzip 圧縮を追加
- parent postMessage を用いた iframe 連携サンプルの整備
- Resend（または別 SMTP）向け送信テンプレート強化・HTML メール対応

---

## 貢献・ライセンス

PR・ Issue は歓迎します。MIT ライセンスです。
