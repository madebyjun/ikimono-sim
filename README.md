# ikimono-sim

ランダムな突然変異と接触による交配だけで、クリーチャーの集団が環境に最適化されていく様子を観察するシミュレーション。シミュレーションの核は Rust で書き、ネイティブの CLI とブラウザ用の WASM の両方にビルドする。ビューアは TypeScript で書く。

- 設計：[docs/design.md](docs/design.md)
- 契約とルール：[docs/contract.md](docs/contract.md)
- 進化モデルの細部と tuning：[crates/sim-core/README.md](crates/sim-core/README.md)
- 脳の切除実験：[docs/knockout.md](docs/knockout.md)
- シナリオと extinction-demo の強さの決め方：[scenarios/README.md](scenarios/README.md)

## ビューア

```bash
npm install
npm run build:wasm
npm run dev
```

`http://localhost:5173/?scenario=default&sim=real` を開く。

## CLI

```bash
npm run sim -- run scenarios/default.json --seed 3
npm run sim -- batch scenarios/extinction-demo.json --seeds 1-24 --set params.foodGrowthRate=0.007
npm run sim -- record scenarios/default.json --out e2e/out/default.ikimono.gz
```

`record` で書いたファイルは、ビューアの「開く」で読み込める。

## 確認

```bash
npm run check:sim
npm run e2e:evolution
npm run e2e:replay -- --sim real
npm run e2e:viewer
```
