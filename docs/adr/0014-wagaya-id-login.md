# 0014. 執筆サービスのログインを Wagaya ID にする

- 状態：採用（ADR 0011 のログイン部分を置き換える）
- 日付：2026-12-10
- フェーズ：5

## 背景

- ADR 0011 では Cloudflare Access でログインする前提にしていたが、まだ設定していなかった。
- 本人が、`blog-writer.wagaya.org` に置き、Wagaya ID（`auth.wagaya.org`、OpenID Connect）でログインすることに決めた。
- 学習側 CLI（`bw deploy`・`bw remote`）も、サービスに接続できる必要がある。

## 決定

- 人は Wagaya ID でログインする。Worker が OIDC の利用側（RP）になる。
  - Authorization Code ＋ PKCE S256、state、nonce。コードの交換は `client_secret_basic`。
  - ID トークンの署名・issuer・audience・期限・nonce の検証は `openid-client`（Wagaya ID のサンプルと同じ）に任せる。
  - コールバックは `https://blog-writer.wagaya.org/auth/callback`。スコープは `openid profile email`。
- ログイン途中の値（PKCE verifier・state・nonce・戻り先）とセッションは D1 に置く（`migrations/0003_auth.sql`）。
  - Worker は複数のインスタンスで動くので、メモリには置けない。
  - Cookie には乱数の ID だけを署名付きで入れる（`__Host-`、Secure、HttpOnly、SameSite=Lax）。D1 には ID の SHA-256 を置く。
  - ログイン途中の値は 10 分で切れ、一度しか使えない。セッションは 30 日で切れ、ログアウトで消す。
- 使える人は `(iss, sub)` で決め、`ALLOWED_SUBS` に並べる。
  - 載っていない人はログインはできても使えない。その画面に本人の `sub` を出すので、それを加える。
  - リストから外せば、そのセッションもすぐに使えなくなる。
- Cookie でのアクセスでは、別サイトからの書き込み（`Origin` が違う）を拒否する。
- CLI は `Authorization: Bearer <SERVICE_TOKEN>` で接続する。CLI 側は `BW_SERVICE_TOKEN` から読む。
- 秘密の値は `wrangler secret put` で置き、Git・チャット・ログに出さない。
  - 秘密：`WAGAYA_CLIENT_SECRET`、`SESSION_SECRET`（32 文字以上）、`ALLOWED_SUBS`、`SERVICE_TOKEN`（32 文字以上）、`GEMINI_API_KEY`。
  - `vars` に置くもの：`WAGAYA_ISSUER`、`WAGAYA_CLIENT_ID`。どちらも公開してよい。
- 設定がそろうまでは、`/api/*` は 503 で拒否する。
- `workers.dev` のアドレスは止め、カスタムドメインだけで受ける。
- Cloudflare Access 用のコードは外す。

## 理由

- 本人の他のサービスと同じ ID でログインでき、Cloudflare Zero Trust の設定が要らない。
- ログインの検証を Worker 自身が行うので、経路の設定を誤っても素通りにならない。

## 影響・見直す条件

- 確かめ方：`apps/web/test/auth.test.ts` で、模擬の Wagaya ID を相手に次を確かめる。
  - ログインの流れ。
  - state や nonce が違う場合、他のアプリ向け・期限切れ・他の発行元の ID トークンを拒否すること。
  - 一度しか使えないこと。
  - 許可リスト、ログアウト、別サイトからの書き込み、CLI のトークン。
- 本番では、ブラウザーでログイン・同意・コールバック・セッションまで確かめる。
- 利用者が増えたら、許可リストを D1 の表にする。
