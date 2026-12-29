# ふたりの思い出

ふたりの思い出を記録するアプリ（PWA）。データはiPhone内（IndexedDB）に保存し、相手とつながると、端末で暗号化してからFirebaseで同期します。

## プッシュ通知

`functions/` が送信役（Cloud Functions）、`sw.js` が受け取り役です。通知の中身は暗号文のまま届き、受け取った端末で開きます。サーバーに見えるのは、だれからだれへ通知があったかと、お薬の時刻だけです。

送信役とFirestoreのルールの反映（FirebaseをBlazeプランにしたあと、Cloud Shellで）：

```
git clone https://github.com/koyata-kibi/omoide.git && cd omoide && npm --prefix functions ci && firebase deploy --only functions,firestore:rules --force
```

初回は権限の準備が間に合わずに失敗することがあります。数分待って `firebase deploy --only functions,firestore:rules --force` をもう一度実行してください。
