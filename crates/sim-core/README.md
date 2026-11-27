# sim-core

`docs/design.md` の進化モデルを実装した `contract::SimEngine`（`sim_core::Engine`）。ここには、design.md が決めていない細部と、シナリオの `tuning` で変えられる係数を書く。

```bash
CARGO_TARGET_DIR=target/a npm run check:sim        # 決定論チェック → e2e/out/determinism-real.json
CARGO_TARGET_DIR=target/a npm run e2e:evolution    # 進化の確認 → e2e/out/evolution-*.json / .csv
```

## 1 tick の順序

1. 感知と判断：tick の最初の状態（位置・餌・その tick の温度）から全個体の脳の出力を求める。`inspect` の `brain` はこれと同じ値になる
2. イベントの開始・終了、餌の再生、regionWipe による餌の消去
3. 旋回・移動・代謝・摂食（個体の並び順）、年齢とクールダウンの更新
4. 死亡の判定（優先順：wipe → temperature → starvation → oldAge）
5. 交配（個体の並び順。相手は接触している中で最も近い個体。1 tick に 1 回まで）
6. 補充（`tick < rescueUntilTick` の間だけ）。`rescueEnded` は `tick == rescueUntilTick` の step で出す
7. 種の絶滅の判定、`speciesRefreshTicks` ごとの代表の選び直し

## モデルの細部

### 世界

- 肥沃度：周期境界の値ノイズ 2 オクターブ（格子の間隔は `fertilityScale` とその半分）。ノイズの値の分位点 `fertilityLow`〜`fertilityHigh` を 0〜1 に滑らかに写し、下限 `fertilityFloor` を足す。分位点で切るので、肥沃な面積の割合は seed によらずほぼ一定になる
- セルの餌の上限：`foodMaxPerCell × 肥沃度`
- 再生：`Δ = foodGrowthRate × 飢饉の倍率 × (餌 + foodSeed × 上限) × (1 − 餌 / 上限)`。`foodSeed` があるので、食べ尽くされたセルや壊滅したセルも生え直す
- 温度：`contract::events::latitude_offset`（design.md の式）。`tempAhead` は折り返した先の温度を見る

### 体とエネルギー

- 半径：`size × (0.5 + 0.5 × min(1, age / maturityAge))`
- maxEnergy：`energyPerSize2 × size²`
- 1 tick のコスト：
  `半径² × (baseCost × 老化 × (1 + tempStressCost × ずれ²) + moveCost × 速さ²) + fixedCost + senseCost × senseRange + toleranceCost × tempTolerance`
  - ずれ = `|その場の温度 − optimalTemp| / tempTolerance`。`tempLethal` を超えると temperature で死ぬ
  - 老化 = `1 + senescenceCost × max(0, (age / maxAge − senescenceStart) / (1 − senescenceStart))`
  - `fixedCost` は体の大きさによらない固定費。これがないと size は下限に張り付く
- 摂食：自分のいるセルの餌の `min(1, eatRate × 半径)` 倍を食べる（体の幅ぶんだけ刈り取る）。満腹なら入るぶんだけ。得るエネルギーは `食べた量 × foodEnergy`
  - 餌が薄いときの取り分が半径に比例し、コストは半径² に比例するので、size の釣り合う点は `√(固定費 / 半径²あたりの費用)` のあたりになる
- 左：向き `(hx, hy)` に対して `(hy, −hx)`（y が下向きの画面で見て左）。`turn > 0` で左へ曲がる

### 交配

- design.md の条件に加え、`maxPopulation` に達している間は交配そのものが起きない（親は何も払わない）
- 子のエネルギーは両親の `offspringInvestment × energy` の合計。子の maxEnergy を超えるぶんは、両親から取らない
- 親は交配のたびに `mateCost × maxEnergy` を失い、`mateCooldown` tick のあいだ交配できない
- 贈与と `mateCost` を払ってもエネルギーが残る個体だけが交配に応じる（`energy × (1 − offspringInvestment) > mateCost × maxEnergy`）
- 突然変異：遺伝子ごとに確率 `mutationRate`、大きさは `Rng::normal() × mutationScale × 範囲`。範囲の外に出たぶんは折り返す（切り詰めると境界に値が溜まるため）。hue は環状に回す。脳の重みの範囲は `±brainWeightLimit`
- 子の向きは乱数で決める。世代は両親の大きいほう + 1

### 初期個体と補充個体

- 形質は範囲の一様乱数。ただし
  - optimalTemp：生まれた場所のその時点の温度 + `Rng::normal() × initialTempSpread`
  - matePickiness：`[0, initialPickinessMax]`
  - diet：0
- 脳の重み：`±brainInitScale` の一様乱数。既定を 0.1 と小さくしてある。±1 だと旋回の出力が個体ごとにほぼ一定の偏りを持ち、その場で回り続けて交配相手に出会えない
- 年齢：`[0, maxAge × initialAgeSpread)` の一様乱数（寿命で一斉に死なないように）
- エネルギー：`initialEnergy × maxEnergy`。餌の初期値は `initialFood × セルの上限`

### 乱数イベントの展開

`randomEvents` は `new` の中で、seed から派生した別系統の乱数で予定表にする。

- 間隔：`meanIntervalTicks × [0.5, 1.5)` の一様乱数（指数分布は ln が要るので使わない）
- severity `s`（`severity` の範囲の一様乱数、0〜1 に切り詰め）から：
  - temperatureShift：`delta = ±eventTempDeltaMax × s`（確率 `eventColdChance` で寒冷化）、`rampTicks = eventTempRamp`、`durationTicks = eventTempDurationMin〜Max` を s で内分
  - famine：`foodGrowthMultiplier = 1 − eventFamineDepth × s`、`durationTicks = eventFamineDurationMin〜Max` を s で内分
  - regionWipe：中心は一様乱数、`radius = eventWipeRadiusMax × s × min(worldWidth, worldHeight)`

## 遺伝的距離と diversity

```
距離 = √( distTraitWeight × 平均_形質[(差 / 範囲)²] + distBrainWeight × 平均_重み[(差 / (2 × brainWeightLimit))²] )
```

- 形質は diet を除く 9 個。hue は環状の差（`hue_diff`、0〜1）
- 脳の重みはバイアスを含む 114 個
- 種分け（`speciesThreshold`）と `TickStats.diversity` は同じ距離を使う
- `diversity` は生きている個体の対の距離の平均。40 体を超えるときは、並び順で等間隔に取った 40 体の全対（780 対）で求める。シミュレーションの乱数は使わない
- 既定の重み（0.2 / 0.8）では、初期個体どうしの距離が 0.17 前後、進化した集団の中の平均が 0.15〜0.2 になる。`speciesThreshold = 0.2` のとき、初期の種は 3〜5、既定のシナリオの 10 万 tick で生まれる種は 40〜220 ほど

## 既定の SimParams

ダミーと違うのは `foodGrowthRate`（0.006）、`initialPopulation`（300）、`rescueMinPopulation`（80）。ほかは `default_params()` を参照。

## tuning のキー

知らないキーがあると `Engine::new` はエラーを返す。既定値の正本は `src/tuning.rs`。

| キー | 既定 | 意味 |
|---|---|---|
| energyPerSize2 | 1.0 | maxEnergy ÷ size² |
| foodEnergy | 4.0 | 餌 1 単位のエネルギー |
| eatRate | 0.008 | 1 tick にセルの餌から刈り取る割合 ÷ 半径 |
| baseCost | 0.001 | 基礎代謝 ÷ 半径² |
| moveCost | 0.001 | 移動コスト ÷ (半径² × 速さ²) |
| fixedCost | 0.06 | 体の大きさによらない固定費 |
| senseCost | 0.0001 | 感覚の維持費 ÷ senseRange |
| toleranceCost | 0.006 | 耐性の維持費 ÷ tempTolerance |
| tempStressCost | 1.0 | 温度のずれ² にかかる基礎代謝の割増 |
| tempLethal | 2.5 | 温度で死ぬずれ（tempTolerance の何倍か） |
| senescenceStart | 0.7 | 老化が始まる年齢（maxAge に対する割合） |
| senescenceCost | 2.0 | maxAge での基礎代謝の割増 |
| mateCost | 0.3 | 交配 1 回で親が失うエネルギー ÷ maxEnergy |
| mateCooldown | 80 | 交配後に交配できない tick 数 |
| initialEnergy | 0.6 | 初期・補充個体のエネルギー ÷ maxEnergy |
| initialFood | 0.5 | tick 0 の餌 ÷ セルの上限 |
| initialAgeSpread | 0.5 | 初期・補充個体の年齢の上限 ÷ maxAge |
| initialTempSpread | 5.0 | 初期・補充個体の optimalTemp のばらつき（℃） |
| initialPickinessMax | 0.3 | 初期・補充個体の matePickiness の上限 |
| foodSeed | 0.2 | 餌が 0 でも生えるぶん（上限に対する割合） |
| fertilityFloor | 0.05 | 肥沃度の下限 |
| fertilityLow | 0.35 | これ以下の分位のセルは肥沃度が下限 |
| fertilityHigh | 0.75 | これ以上の分位のセルは肥沃度 1 |
| brainWeightLimit | 3.0 | 脳の重みの絶対値の上限 |
| brainInitScale | 0.1 | 初期・補充個体の脳の重みの幅 |
| distTraitWeight | 0.2 | 遺伝的距離での形質の重み |
| distBrainWeight | 0.8 | 遺伝的距離での脳の重み |
| eventTempDeltaMax | 12.0 | 乱数の temperatureShift の最大の変化（℃） |
| eventColdChance | 0.7 | 乱数の temperatureShift が寒冷化になる確率 |
| eventTempRamp | 300 | 乱数の temperatureShift の rampTicks |
| eventTempDurationMin / Max | 2000 / 8000 | 乱数の temperatureShift の durationTicks |
| eventFamineDurationMin / Max | 500 / 2000 | 乱数の famine の durationTicks |
| eventFamineDepth | 0.5 | 乱数の famine の深さ（倍率 = 1 − 深さ × severity） |
| eventWipeRadiusMax | 0.45 | 乱数の regionWipe の最大半径 ÷ 世界の短辺 |
| lesionInputs | 0 | id が奇数の個体の脳で 0 にする入力。`BRAIN_INPUTS` の番号 i ごとに 2^i を足した値。切除実験用 |
| lesionOutputs | 0 | 0 でなければ、id が奇数の個体の脳の出力を 0 にする。切除実験用 |

## examples/evolution

```bash
CARGO_TARGET_DIR=target/a cargo run --release -p sim-core --example evolution -- <scenario.json> \
  [--seeds 1-3|1,4,9] [--ticks N] [--set tuningKey=value]... [--param paramKey=value]... \
  [--out-dir dir] [--tag name] [--jobs N]
```

- `--seeds` を省くと、シナリオの seed から連続する 3 つ。`--jobs` は同時に走らせる seed の数（1 つの実行の中は単一スレッド）
- 出力（`<tag>` の既定はシナリオの name）
  - `evolution-<tag>-seed<N>.json` / `.csv`：`statsInterval` ごとの時系列（個体数・種の数・多様性・形質の平均と標準偏差・採餌の指標）と要約（開始と終了の比較、イベントごとの結果）
  - `evolution-<tag>-summary.json`：seed ごとの要約と判定。同じ入力ならバイト単位で同じになる
  - `evolution-<tag>-perf.json`：実測の ticks/秒と平均個体数（実行ごとに変わるので別ファイル）
- 採餌の指標
  - `patchFocus`：個体のいるセルの餌の平均 ÷ 全セルの餌の平均（標本ごとに `render_frame` から求め、窓の中で平均する）。餌の濃い場所に居られているかを表し、満腹の頭打ちや体の大きさに左右されない。でたらめに動く個体は、自分の足元を食べ減らすぶん 1 を少し下回る
  - `intakePerCapita`：個体あたり・tick あたりの摂食量（累積カウンタの差分）
  - `searchEfficiency`：`intakePerCapita ÷ セルあたりの餌の量`
  - `intakePerDistance`：移動距離あたりの摂食量
- 判定（どれかを満たさない seed があると終了コード 1）
  - `selfSustained`：最後の tick まで走り、個体が残っている
  - `patchFocusImproved`：開始の窓（最初の 2000 tick。全体の 1/10 が上限）より、進化後の窓の `patchFocus` が高い。進化後の窓は、予定されたイベントがあれば最初のイベントの直前（長さは全体の 1/10）、なければ最後の 1/10。最後の窓の値も `foraging.end` に残す
  - `traitsNotPinned`：diet と hue（環状）を除く形質の平均が、どれも範囲の両端 5% の外にある
  - `intakePerCapitaImproved` と `searchEfficiencyImproved` は記録するだけで、判定には使わない。環境収容力に達すると個体あたりの摂食量は代謝と釣り合う値に落ち着き、開始時は餌が余っていて満腹で頭打ちになるので、どちらも採餌のうまさだけを表さない

## examples/knockout

[docs/knockout.md](../../docs/knockout.md) の切除実験。

```bash
npm run experiment:knockout
CARGO_TARGET_DIR=target/a cargo run --release -p sim-core --example knockout -- <scenario.json> \
  [--seeds 1-12] [--split 30000] [--window 500] [--out-dir dir] [--tag name] [--jobs N]
```

- 出力は `knockout-<tag>-summary.json`。腕ごとの符号検定と判定、seed ごと・腕ごとの両半分の生存数と子の数。同じ入力ならバイト単位で同じになる
