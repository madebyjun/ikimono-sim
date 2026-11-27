# 契約とルール

世界の中身（遺伝子・脳・ライフサイクル・イベント）は [design.md](design.md) にある。ここでは、部品どうしの約束と作業のルールを決める。

## 構成と担当

```
crates/contract   リード     Rust の契約：型・SimEngine トレイト・遺伝子の配置・イベント関数・乱数・バイト列・決定論チェック
crates/dummy      リード     契約を満たすだけのダミーエンジン（B の動作確認用）
crates/sim-core   A          本物の進化モデル（SimEngine の実装）
crates/sim-wasm   B          wasm-bindgen によるブラウザ向けの包み
crates/sim-cli    B          ネイティブの CLI（run / batch / record / check）
src/contract      リード     TS の契約：型・codec・イベント関数
src/reference     リード     TS のダミーシミュと、同じスレッドで動く参照用の ReplayService（C の開発用）
src/engine        B          WASM を読み込み、TS の Sim として出す（SimLoader）
src/replay        B          ワーカー・キーフレーム・シーク・保存と読込（ReplayService）
src/viewer        C          ビューア
index.html        C
scripts/build-wasm.ts  B
e2e/replay*.ts    B
e2e/viewer*.ts    C
scenarios, docs   リード
```

- 自分の担当外のファイルは編集しない。読むのは自由
- `package.json`、ルートの `Cargo.toml`、`tsconfig.base.json`、`vite.config.ts` は編集しない。担当ディレクトリの中の `tsconfig.json` と `Cargo.toml` は、そのディレクトリの担当者が編集してよい
- 依存は宣言済みのものだけを使う。どうしても足りないときは、作業を止めずに最終報告に書く
- 契約が足りない・矛盾していると気づいたら、契約のファイルは直さない。手元で回避できるなら回避し、できなければその部分を止めて、最終報告に具体的に書く
- git に書き込む操作（commit、switch、stash、reset、checkout -- など）はしない
- Rust のビルドは `CARGO_TARGET_DIR=target/<担当>`（`target/a`、`target/b`、`target/c`）で行う。3人が同時にビルドしてもロック待ちにならないようにするため
- Vite の開発サーバーは、B が 5174 番、C が 5175 番のポートを使う（`--port <番号> --strictPort`）
- `sim-wasm` と `sim-cli` は、sim-core を feature `real` の向こうに置いている（統合後は既定でオン）。並行して作業していたとき、A の作業中のコードが壊れていても B のビルドが止まらないようにするためだった。外すときは `node scripts/build-wasm.ts --no-real`
- `rm` はフックで止められている。ファイルを消すときは `trash` を使う

## 決定論

この設計の要は、同じ seed なら同じ結果になることと、キーフレームから再計算すると連続して走らせた場合と完全に同じ状態になることにある。これが崩れると、シークもファイルの読み直しも、ネイティブとブラウザの突き合わせもできなくなる。

- 状態はすべて snapshot に入れる。乱数の状態、ID のカウンタ、種の代表、クールダウン、累積カウンタ、出したイベントの記録などが該当する。シナリオから毎回同じように作り直せるもの（params、肥沃度マップ、イベントの予定表）は入れなくてよい
- `step()` が読んでよいのは、snapshot の中身とシナリオだけ。時刻・環境変数・グローバル変数には依存しない
- `HashMap` / `HashSet` は使わない。反復の順序が実行ごとに変わるため。`BTreeMap` か `Vec` を使う
- 浮動小数で使ってよいのは、`+ − × ÷`、`sqrt`、`abs`、`min` / `max` / `clamp`、`floor` / `ceil` / `round` / `trunc`、整数との変換、整数の `%` だけ
  - `sin` `cos` `tan` `atan2` `exp` `ln` `powf` `powi` `tanh` `hypot` `cbrt` `mul_add` は使わない。ネイティブの libm と WASM とで結果がずれるため
  - 正規分布は `Rng::normal`（一様乱数 4 つの和）、回転は向きベクトルの演算、活性化は `softsign` を使う
- 1つの実行の中ではスレッドを使わない。並列化は seed をまたぐ場合（バッチ）だけにする
- 観察用のメソッド（`stats` `render_frame` `inspect` `species` `snapshot` `scheduled_events` `is_extinct`）は状態を変えない。内部可変性（`RefCell`、`Cell` など）も使わない。多様性の計算で標本を取る場合も、シミュレーションの乱数を消費しない
- snapshot は正規形にする。`restore(s)` の直後の `snapshot()` は `s` とバイト単位で一致すること
- `restore` は、それまでの状態を完全に置き換える。途中まで走ったインスタンスに restore しても、新しいインスタンスに restore した場合と同じ未来になること
- 確認は `contract::harness`。ダミーは `npm run check:dummy`、本物は `npm run check:sim` で回す。結果は `e2e/out/determinism-*.json` に出る。9 項目すべての PASS を完成の条件とする

## エンジン（A が実装し、B が使う）

- Rust の `contract::SimEngine` トレイトがそのまま契約になる。tick と ID は `u32`。WASM の境界で u64 が BigInt になるのを避けるため
- `new(scenario)` で初期状態（tick 0）を作る。乱数のイベントはここで予定表に展開し、`random: true` を付ける。予定表は startTick 順に並べ、`index` を 0 から振り直す
- `step()` は 1 tick 進め、その tick に起きたことを `SimEvent` で返す
  - `envEventStart` は startTick に、`envEventEnd` は endTick に出す（`contract::events::event_end_tick`）
  - `regionWipe` は startTick の step の中で効かせる。active なのはその 1 tick だけ
  - 温度は `contract::events` の `season_offset_at` と `temperature_offset_at` で求める。ビューアも同じ式で背景を描く
  - `speciesBorn` は step の中で生まれた種についてだけ出す。初期個体の種は、`species()` の `bornTick: 0` で分かる
  - `rescueEnded` は `rescueUntilTick` の step で一度だけ出す。`populationExtinct` は全滅した step で一度だけ出す
- 全滅したあとに `step()` を呼んでもかまわない。tick は進み、イベントは返さない
- `TickStats` の意味
  - `total*` と `deathsByCause` は tick 0 からの累積
  - `diversity` は、生きている個体どうしの遺伝的距離の平均。形質は範囲で正規化し、脳の重みも含める。重みづけは A が決め、sim-core の README に書く
  - `speciesCounts` は id の昇順
  - 個体がいないときの平均は 0 にする
- `RenderFrame`
  - `energy` は energy ÷ maxEnergy（0–1）、`age` は age ÷ maxAge（0–1）
  - 座標は世界座標で、原点は左上、y は下向き
  - `activeEvents` は、その tick に active な予定表の index
- `inspect(id)`：いない id なら `None`。`brain` は、その tick の状態から入力を計算して NN に通した値
- 脳の重みの並び（`i` は入力、`h` は隠れ層、`o` は出力の番号）
  - `w1[h][i] = genome[W1_OFFSET + h * N_IN + i]`、`b1[h] = genome[B1_OFFSET + h]`
  - `w2[o][h] = genome[W2_OFFSET + o * BRAIN_HIDDEN + h]`、`b2[o] = genome[B2_OFFSET + o]`
  - `hidden[h] = softsign(b1[h] + Σ_i w1[h][i] × inputs[i])`、`outputs[o] = softsign(b2[o] + Σ_h w2[o][h] × hidden[h])`
- 温度の場：`T(y) = temperatureGlobal + latitudeGradient × (0.5 − |2y / worldHeight − 1|)`。式は Rust の `contract::events::latitude_offset` と TS の `latitudeOffset`（`src/contract/events.ts`）の一か所に置き、エンジンもビューアもそれを呼ぶ。RenderFrame は世界の大きさを持たないので、`worldHeight` は `meta.params` から取る
- `tuning`（シナリオの自由な数値）のキーと意味は、A が `crates/sim-core/README.md` に書く。params にないコスト係数などを、シナリオから調整できるようにするためのもの

## TS との境界（B）

- `src/engine/index.ts` で `export const loadSim: SimLoader` を公開する。`SimChoice` が `'real'` なら sim-core、`'dummy'` なら dummy を WASM の中で選ぶ
- Rust のエンジン（real と dummy）の `SimSnapshot` は `{ schemaVersion: 1, tick, state: Uint8Array }`（state はエンジンが作るバイト列）。型の `SnapshotValue` がもっと広いのは、TS の参照用ダミーが構造のままの状態を入れているため
- Rust の JSON（serde、camelCase）と TS の型は、キーの集合まで一致させる。B は、実際に Rust から出た JSON と TS の型のキーを突き合わせる E2E を持つ
- ネイティブと WASM で、同じシナリオのキーフレームのハッシュ（`contract::harness::state_hash`）が一致すること。これも B の E2E で確かめる

## 再生（B が実装し、C が使う）

- `ReplayService` / `ReplaySession`（`src/contract/replay.ts`）。`src/replay/index.ts` で `export const replay: ReplayService` を公開する
- シミュレーションはワーカーの中で全速で先に進める。ビューアは計算の終わった範囲を好きな速さで再生する
- `frameAt(t)` は `0 ≤ t ≤ computedTick` の範囲だけ受け付け、範囲外なら reject する
  - 連続再生（直前に返した tick から k だけ進める）は k step で済ませる
  - ランダムなシークでも、最大 keyframeInterval step で済ませる
  - フレームは Transferable で受け渡す
- 先へ進めるシミュレーションと、再生用のシミュレーションは別のインスタンスにする。再生のために、先へ進める側を止めない
- `stats()` は statsInterval ごとの標本と、最後の tick の標本
- `events()` は先へ進める側が出したものだけを記録する。再計算で出たイベントは捨てる
- 参照用の実装として `src/reference/inline-session.ts` がある。動作はこれと一致させること

## ファイル形式

- 保存ファイルは `SessionFile` を `src/contract/codec.ts` の `encode` で JSON にし、UTF-8 にしたもの。gzip してもよい（先頭が `1f 8b` なら gzip とみなす）
- codec：型付き配列は `{"$ta":"u8","b64":"..."}` に、`-0` / `NaN` / `±Infinity` は `{"$num":"..."}` にする。それ以外は素の JSON
- Rust 側は `contract::session::SessionFile` が同じ形を読み書きする。ネイティブの CLI で `record` したファイルを、ブラウザで開いてシークできること。逆向き（ブラウザで保存したファイルを Rust で読むこと）は求めない
- serde_json はワークスペースで `float_roundtrip` を有効にしてある。既定のままだと f64 の読み込みが厳密でなく、往復で値がずれる（`npm run check:session` で確認済み）
- `BatchResult`（`kind: "ikimono-batch"`）は CLI の `batch` が出し、ビューアが読む

## CLI（B）

`npm run sim -- <command>` で呼ぶ。リードがパラメータを調整するときに回すので、出力は機械が読める JSON にし、標準出力には短い要約を出す。

- `run <scenario> [--sim real|dummy] [--seed N] [--ticks N] [--out path]`：1回走らせ、stats・events・species・最終状態の要約を JSON に書く（`kind: "ikimono-run"`）
- `batch <scenario> --seeds A-B [--sim real|dummy] [--ticks N] [--threads N] [--out path]`：seed ごとに並列で走らせ、`BatchResult` を書く
- `record <scenario> [--sim real|dummy] [--seed N] [--ticks N] [--gzip] [--out path]`：`SessionFile` を書く。`.gz` で終わる path も gzip になる
- `check <scenario> [--sim real|dummy] [--seed N] [--ticks N] [--out path]`：決定論チェック
- `--sim` の既定は `real`。`--out` を省くと `e2e/out/sim-<command>-<シナリオ名>…json` に書く
- 終了コードは、使い方の誤りが 2、実行時の失敗が 1
- 同じ入力なら、出力も同じになること（`createdAt` と `engine` を除く）
- どのコマンドも `--set params.<名前>=<値>` と `--set tuning.<キー>=<値>` を何度でも受け付け、シナリオを上書きしてから実行する。出力の JSON には、上書きしたあとのシナリオを入れる

バッチの集計の決め方：

- `before`：イベント開始より前の、最後の stats の標本
- 窓：イベント開始から、次のイベントの開始（なければ実行の終わり）までの半開区間 `[開始, 次の開始)`。最後の窓だけは実行の終わりの標本を含む。窓に標本が1つもないイベントは出力しない
- `minPopulationAfter` / `minPopulationTick`：窓の中の stats 標本での最小値と、その tick
- `survived`：窓の終わりで個体数が 0 より大きいか
- `recoveredTick`：`minPopulationAfter` が `before.population` を下回らなかったときは `startTick`（減らなかった）。下回ったときは、最小値のあと、窓の中で個体数が `before.population` 以上に戻った最初の標本の tick。戻らなければ null

## 書き方

- テストは E2E を基本にする。実行すると `e2e/out/` に検証できる成果物（JSON・画像など）が残り、何度でも同じように再現できるようにする。書いたコードのあとから単体テストを足すことはしない。部品単体を確かめる必要があるときは、先に「壊れ方」を全部書き出してから、コードを書く
- コードコメントには「なぜ別の方法を取らなかったか」だけを書く。何をしているか（How）はコードで、何を確かめるか（What）はテストで、なぜそうするか（Why）はコミットログで表す
- UI には、要らない補助ラベルや説明を置かない。レイアウトで伝える
