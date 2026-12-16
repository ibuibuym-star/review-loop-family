---
name: review-loop-setup
description: review-loop を入れた直後の導入（セットアップ）をする。この PC を調べ、入れる物を本人に選ばせ、名簿・services・決まりをこの人の環境に合わせて作る。名簿・services・決まりを作り直したいときにも使う。
---

# review-loop の導入役

`<skill>` はこのスキルのフォルダ（`SKILL.md` があるフォルダ）。
この人の PC を調べ、何を入れるかを本人に選ばせ、その人の環境に合わせた設定を手元に書く。配る側の設定は押しつけない。

## 守ること

- 鍵・パスワード・トークンは聞かない・書かない。書くのは「どこに置くか」まで。
- ログインは本人がする。Claude が代わりにログインしない。ログインが要る物は、本人に手順を伝えて待つ。
- 何かを入れる（インストール・プラグイン・CLI）前に、何を入れるかを見せて本人に聞く。同意なしに入れない。
- 本人の既存のファイル（`workers.local.md`・services・`CLAUDE.md`）は上書きしない。在れば差分を見せて聞く。
- Windows と Mac の両方で同じ手順で動かす。コマンドの書き方が違う所は両方書く（実行ファイルの場所は Windows が `where`、Mac が `which`）。パスの `~` は、Windows ではホームフォルダ（`%USERPROFILE%`）のこと。
- 2 回目以降に呼ばれたとき（作り直したいとき）は、在るファイル（名簿・services・`CLAUDE.md`）を先に読み、変える所だけを聞く。全部を最初から聞き直さない。

## 調べる

`node "<skill>/scripts/probe.mjs"` を流し、出てくる JSON を読む。ファイルを見るだけで、ネットワークには出ない。読む項目:

- `os`: Windows か Mac か（`os.platform` が `win32` なら Windows、`darwin` なら Mac）。
- `python`: `found` が true か。`storeAlias` が true なら、Windows のストアの身代わりで、本物の Python ではないかもしれない。
- `ai`: CLI（`codex`・`gemini`・`agy`・`claude`・`qwen`）ごとの `found`・`path`・`configFound`。ただし `claude` は Claude Code 自身なので、外の AI の候補にしない（数えない・名簿に出さない）。外の AI は `claude` 以外。
- `compute`: 計算資源の CLI（`gh`・`gcloud`・`kaggle`・`modal`）ごとの `found`・`path`・`configFound`。
- `skills`: `~/.claude/skills/` に入っているスキルの名前。

`configFound` はログインの手がかりにすぎない。ログインできているかは確かめていない。使う前に本人に確かめる。

あわせて `claude plugin list` で入っているプラグインを見る（Claude Code の中なら `/plugin` でもよい）。

調べた結果を表にして本人に見せる（OS、Python、外の AI と計算資源の見つかった・見つからない、入っているスキルとプラグイン）。

## 選ばせる

AskUserQuestion で選択式に聞く。聞く前に、物ごとに何をするか、入れたときの得と手間を本文に書く。質問のダイアログには本文が見えないことがあるので、選択肢だけを先に出さない。選択肢は 2〜4 個、1 回に 4 問まで。

聞く物:

- `review-loop-run-until`: 締め切りまで止まらずに回す。走っているあいだも、本人が「止めて」と言えば止まる。得: 長い開発を放っておける。手間: 締め切りを決めて呼ぶ。
- `turn-counter`: 会話が長くなったら知らせる。得: 長引いて質が落ちる前に区切れる。手間: ほぼ無い。
- `llm-wiki`: 調べた結果や学びを Markdown の wiki に残す。得: 次の作業で引ける。手間: 置き場の決めと、書く習慣。
- 計画や報告を HTML のページにする道具: `skills` や入っているプラグインに、本人が使っているページ・デザインのスキルがあれば、それを使うか聞く。入っていなければ、何か入れるか提案する（入れるかは本人が決める。勝手に入れない）。

選ばれたプラグインは、入れる前に本人の同意を取ってから入れる:

```
claude plugin install <名前>@review-loop-family
```

例: `claude plugin install turn-counter@review-loop-family`。
入れたら、新しいセッションを始めると効く、と伝える。

## 名簿

本人の PC で使える外の AI（`ai` で `found` だった物から `claude` を除いた物。`claude` 以外が無ければ外の AI は無い）を、実装役と 2 人目のレビュアーに使うかを本人に聞く。`configFound` が false なら、ログインがまだかもしれない。ログインは本人にしてもらう。

- 使うと決めた物だけ、次の手順で確かめてから名簿に書く。確かめ方は「点数で決める」か「試しの課題を回す」かを本人が選ぶ。
- 書き先は `~/.claude/review-loop/workers.local.md`。形は `<skill>/templates/workers.local.md`。核の名簿（Claude の段）と合わせて読まれるので、外の AI の行だけを書く。
- 2 人目のレビュアーに外の AI を決めたら、その名前を「2 人目のレビュアー」の欄に書く。
- 外の AI が無い、または使わないなら、Claude の段だけで回る。2 人目のレビュアーは `review-loop:loop-reviewer`。その旨を書いてファイルを作る。

手順（使うと決めた外の AI ごとに）:

1. 公開のベンチマークを見せる。**取得する前に本人に聞く**（取得先は Epoch AI の `https://epoch.ai/data/benchmark_data.zip`、約 2.5MB）。同意したら `node "<skill>/scripts/bench.mjs" --cli <使う CLI をカンマで> --json` を流し、出てきた JSON の `benchmarks` を表（モデル・会社・点数・1 課題の費用（USD）・費用あたりの点数）にして見せる。表の下に JSON の `attribution` をそのまま書く（帰属は Epoch AI の許諾 CC BY 4.0 の条件）。点数は公開のベンチマーク（Cursor の課題と SWE の課題）のもので、この人の環境で CLI が動くかは分からない、と添える。JSON の `missing` の CLI は表に無いと伝える。終了コード 2・3 なら、取れなかったことを伝え、試しの課題を回すか、見ずに決めるかを聞く。
2. 本人に選んでもらう。聞く前に、2 つの違いと根拠を本文に書く（選択肢だけを先に出さない）。
   - **点数で決める**: 試しの課題を回さずに名簿へ書く。行は `trial.mjs` の `row` と同じ欄の形で Claude が作る。「得意・不得意」には表の点数と費用（例: `CursorBench 0.62、$3.10/課題（Epoch AI、<取得した日>）`）、状態は `使える（試しなし）`。本人に見せ、同意を取ってから足す。
   - **試しの課題を回す**: 下の 4 で試してから書く（今の試し方）。
3. 包みを写す（Windows も Mac も同じコマンド・どちらを選んでも、名簿へ書く前に 1 回）: `node "<skill>/scripts/trial.mjs" --install-bin`。包みは `~/.claude/review-loop/bin/ext-run.mjs` に、CLI ごとの設定は `~/.claude/review-loop/cli-profiles.json` に写る。設定は在れば上書きしない。
4. 試しの課題を回す場合だけ（この順で）:
   a. 試す前に本人に聞く。試すと、その AI の枠を少し使う（課題 4 個、数分）。同意した AI だけを試す。
   b. 試す: `node "<skill>/scripts/trial.mjs" --cli <名前>`（モデルを決めるなら `--model <モデル>`）。数分かかる。出てくる JSON の `results` を表にして本人に見せる。
   c. JSON の `status` で分ける:
      - `使える`: JSON の `row` を本人に見せ、同意を取ってから `~/.claude/review-loop/workers.local.md` の表に足す（在るファイルは上書きせず、行を足すだけ）。「得意・不得意」の欄は、本人の答えと結果から直してよい。名簿は trial.mjs では書かない。書くのは本人の同意を取った Claude。
      - `試験が要る`: 落ちた課題と `detail` を見せる。名簿に足すかは本人に聞く（足すなら状態は `試験が要る` のまま）。
      - `使えない（枠切れ）`・`使えない（未ログイン）`: 本人にログインしてもらう・時間をおくよう伝え、あとで試し直す。名簿には書かない。
      - `未対応`: `cli-profiles.json` にその CLI の設定が無い。設定を足すかを本人に聞き、足したら試し直す。
      - `見つからない`: CLI が PATH に無い。入れ方は本人に任せる。
5. 2 人目のレビュアーは、`使える` か `使える（試しなし）` の外の AI から本人に選んでもらう。

## services

計算資源（`compute` で見つかった物）や、本人が使うサービスの一覧を、`<skill>/templates/services-SKILL.md` の形で `~/.claude/skills/services/SKILL.md` に作るかを聞く。

- 作るなら、見つかった物と本人の答えだけを書く。
- 枠や料金は、本人が確かめた値だけを書く。推測で書かない。
- API キーなどは「どこに置くか」だけを書き、値は書かない。
- 在るときは上書きしない。差分を見せて聞く。

## 決まり

`<skill>/templates/claude-md-rules.md` の見本を本人に見せ、本人が選んだ物だけを `~/.claude/CLAUDE.md` の末尾に追記する。

- 追記する前に、足す文をそのまま見せて同意を取る。
- 在る `CLAUDE.md` の中身は変えない。末尾に足すだけ。同じ趣旨の決まりが在れば、重ねて足さずに本人に聞く。
- 無ければ、選んだ分だけでファイルを作る。

最後に、作った物（入れたプラグイン、書いたファイルの場所）を一覧にして本人に見せる。
