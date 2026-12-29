# ふたりの思い出

ふたりの思い出を記録するアプリ（PWA）。データはiPhone内（IndexedDB）に保存し、相手とつながると、端末で暗号化してからFirebaseで同期します。

## プッシュ通知

`worker/` が送信役（Cloudflare Workers の無料プラン、カード登録なし）、`sw.js` が受け取り役です。通知の中身は暗号文のまま届き、受け取った端末で開きます。送信役に見えるのは、だれからだれへ通知があったかと、通知の宛先、お薬の時刻だけです。

1. Cloudflare の Workers & Pages でこのリポジトリを取り込む（名前は `omoide`、設定は `wrangler.jsonc` のまま）。以後、main に入った変更は自動で反映されます
2. できたURL（`https://omoide.….workers.dev`）を `index.html` の `PUSH_URL` に入れる
