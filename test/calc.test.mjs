// 計算ロジックの回帰テスト
//
//   node test/calc.test.mjs
//
// 残高・天井・期待値の計算は、一度壊れても画面上は「それらしい数字」が出てしまい
// 気づきにくい。変更を加えたら必ずこれを実行すること。
// 外部依存なしで動くよう、テストフレームワークは使っていない。

import {
  applyPullToBanner, computePoolPity, systemPulls, GAME_PRESETS,
  totalAmount, monthlyTotal, scheduleCosts
} from '../src/utils/calc.js'
import {
  computeCurrencyBalances, poolTotal, drawFromPool,
  consumptionByTag, effectiveGachaBalance
} from '../src/utils/currency.js'
import { groupBannersIntoPools, migratePurchase, migratePull } from '../src/utils/migration.js'

let passed = 0
let failed = 0

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { passed++; console.log(`  OK   ${label}`) }
  else { failed++; console.log(`  NG   ${label}\n       期待: ${JSON.stringify(expected)}\n       実際: ${JSON.stringify(actual)}`) }
}

function section(name) { console.log(`\n== ${name} ==`) }

// ============ 天井カウンター ============
section('天井カウンター')
{
  const banner = { pityMax: 90, pityCurrent: 62 }

  // 何も出なければ加算されるだけ
  check('通常の加算', applyPullToBanner(banner, 10, 'none').pityCurrent, 72)

  // 10連の3回目で入手 → そこでリセットし、残り7回を積み直す
  const got = applyPullToBanner(banner, 10, 'obtained', 3)
  check('バッチ途中で入手', got.pityCurrent, 7)
  check('入手で保証が外れる', got.guaranteed, false)

  // すり抜けも最高レア排出なのでリセットされ、次回確定になる
  const lost = applyPullToBanner(banner, 10, 'lost', 3)
  check('すり抜けでリセット', lost.pityCurrent, 7)
  check('すり抜けで次回確定', lost.guaranteed, true)

  // 天井に到達したら確定入手扱い、超過分は繰り越す
  const pity = applyPullToBanner({ pityMax: 90, pityCurrent: 85 }, 10, 'none')
  check('天井到達で確定入手', pity.obtained, true)
  check('天井の超過分を繰り越す', pity.pityCurrent, 5)
}

// ============ 天井枠(バナー間の引き継ぎ) ============
section('天井枠')
{
  const banners = [{ id: 'b1', poolId: 'p1' }, { id: 'b2', poolId: 'p1' }]
  const records = [
    { bannerId: 'b1', date: '2026-07-01T00:00:00Z', pullCount: 20, outcome: 'none' },
    { bannerId: 'b2', date: '2026-08-01T00:00:00Z', pullCount: 10, outcome: 'none' }
  ]

  const carry = { id: 'p1', pityMax: 90, openingPity: 0, carryOver: true, openingDate: '' }
  check('バナーを跨いで引き継ぐ', computePoolPity(carry, banners, records).pityCurrent, 30)

  const noCarry = { id: 'p1', pityMax: 200, openingPity: 0, carryOver: false, openingDate: '' }
  check('引き継がない枠は最新バナーのみ', computePoolPity(noCarry, banners, records).pityCurrent, 10)

  // 別の枠の記録は混ざらない
  const other = [...records, { bannerId: 'b9', date: '2026-08-02T00:00:00Z', pullCount: 50, outcome: 'none' }]
  check('別枠は混ざらない', computePoolPity(carry, banners, other).pityCurrent, 30)

  // 記録の並び順に依存しない(日時順に再生される)
  check('順序に依存しない',
    computePoolPity(carry, banners, [...records].reverse()).pityCurrent, 30)

  // 記録を消せばその分だけ戻る(削除しても整合が取れる)
  check('記録を消すと戻る',
    computePoolPity(carry, banners, records.slice(0, 1)).pityCurrent, 20)
}

// ============ 通貨残高(有償・無償プール) ============
section('通貨残高')
{
  const app = {
    id: 'a1', openingDate: '',
    currencies: [
      { id: 'purchase', name: '課金通貨', openingPaid: 0, openingFree: 0, yenPerUnit: 52 },
      { id: 'main', name: 'ガチャ通貨', openingPaid: 0, openingFree: 0, yenPerUnit: 0.69 }
    ]
  }

  // 無償から先に引かれる
  const drawn = drawFromPool({ paid: 100, free: 30 }, 50)
  check('無償優先で引く', { paid: drawn.paid, free: drawn.free }, { paid: 20, free: 30 })

  // 有償限定は有償からだけ引く
  const paidOnly = drawFromPool({ paid: 100, free: 30 }, 50, true)
  check('有償限定は有償から', { paid: paidOnly.paid, free: paidOnly.free }, { paid: 50, free: 0 })

  // 交換は、引かれた有償・無償の比率で配分される
  const records = {
    acquisitions: [
      { appId: 'a1', currencyId: 'purchase', date: '2026-08-01T00:00:00Z', amountYen: 10000, isFree: false, quantity: 20 },
      { appId: 'a1', currencyId: 'purchase', date: '2026-08-01T01:00:00Z', amountYen: 0, isFree: true, quantity: 20 }
    ],
    exchanges: [
      { appId: 'a1', date: '2026-08-02T00:00:00Z', fromCurrencyId: 'purchase', fromQty: 40, toCurrencyId: 'main', toQty: 3000 }
    ],
    consumptions: [],
    adjustments: []
  }
  const b = computeCurrencyBalances(app, records)
  check('交換の按分', { paid: b.main.paid, free: b.main.free }, { paid: 1500, free: 1500 })
  check('交換元は空になる', poolTotal(b.purchase), 0)
}

// ============ 残高の実測による調整 ============
section('残高の実測')
{
  const app = {
    id: 'a1', openingDate: '',
    currencies: [{ id: 'main', name: '石', openingPaid: 0, openingFree: 0, yenPerUnit: 1.85 }]
  }
  const now = '2026-08-10T00:00:00.000Z'
  const before = new Date(new Date(now).getTime() - 1).toISOString()

  // 「引く前」の残高を入力する → 消費分はアプリ側で差し引く
  const records = {
    acquisitions: [],
    exchanges: [],
    consumptions: [{ appId: 'a1', currencyId: 'main', date: now, quantity: 1600, tag: 'ガチャ' }],
    adjustments: [{ id: 'j1', appId: 'a1', currencyId: 'main', date: before, observedTotal: 10000 }]
  }
  check('実測10000から1600消費', poolTotal(computeCurrencyBalances(app, records).main), 8400)

  // 記録漏れの消費は「使途不明」として集計に現れる
  const unknownRecords = {
    acquisitions: [],
    exchanges: [],
    consumptions: [],
    adjustments: [
      { id: 'j0', appId: 'a1', currencyId: 'main', date: '2026-08-01T00:00:00Z', observedTotal: 5000 },
      { id: 'j1', appId: 'a1', currencyId: 'main', date: '2026-08-05T00:00:00Z', observedTotal: 3000 }
    ]
  }
  const agg = consumptionByTag(app, [], { records: unknownRecords })
  const unknown = agg.find(x => x.tag === '使途不明')
  check('記録漏れを使途不明に計上', unknown?.currencies[0].qty, 2000)
}

// ============ 金額の原則 ============
section('金額の原則')
{
  // 課金額は acquisitions からのみ算出する。消費や交換は関与しない
  const acquisitions = [
    { appId: 'a1', date: '2026-08-01T00:00:00Z', amountYen: 12000, isFree: false, quantity: 8080 },
    { appId: 'a1', date: '2026-08-02T00:00:00Z', amountYen: 0, isFree: true, quantity: 1600 }
  ]
  check('課金額は取得記録のみ', totalAmount(acquisitions), 12000)
  check('無償は課金額に含めない', acquisitions.filter(a => a.isFree)[0].amountYen, 0)
}

// ============ 実質残高 ============
section('実質残高')
{
  // 課金通貨を交換すれば使える分を合算する(ユーザーが足し算しなくて済む)
  const app = {
    id: 'a1', currencyPerPurchaseUnit: 1,
    currencies: [
      { id: 'purchase', name: '創世結晶', balance: { paid: 680, free: 0 }, total: 680 },
      { id: 'main', name: '原石', balance: { paid: 0, free: 3000 }, total: 3000 }
    ]
  }
  check('1:1で合算', effectiveGachaBalance(app, 'main').total, 3680)

  const ef = {
    id: 'a2', currencyPerPurchaseUnit: 75,
    currencies: [
      { id: 'purchase', name: '展延源石', balance: { paid: 100, free: 0 }, total: 100 },
      { id: 'main', name: '赤晶玉', balance: { paid: 0, free: 2000 }, total: 2000 }
    ]
  }
  check('レート1:75で合算', effectiveGachaBalance(ef, 'main').total, 9500)
}

// ============ 期待値エンジン ============
section('期待値エンジン')
{
  // 原神系: ソフト天井込みの★5期待回数 × (2 - PU率)
  const genshin = GAME_PRESETS.find(g => g.key === 'genshin')
  const r = systemPulls(genshin.banners[0].system)
  check('原神 期待回数(小数1桁)', Math.round(r.expected * 10) / 10, 93.4)
  check('原神 最大回数', r.max, 180)

  // 天井交換型
  const spark = systemPulls({ type: 'spark', pickupRate: 0.7, ceiling: 200 })
  check('天井交換型 期待回数', Math.round(spark.expected * 10) / 10, 107.8)

  // 天井なしは幾何分布、上限なし
  const noCeiling = systemPulls({ type: 'spark', pickupRate: 0.6, ceiling: 0 })
  check('天井なしの期待回数', Math.round(noCeiling.expected), 167)
  check('天井なしは上限なし', noCeiling.max, null)

  // 完凸(7体)は7倍になる
  const schedule = {
    costPerPull: 160,
    system: genshin.banners[0].system,
    targetOptions: [{ id: 't1', copies: 1 }, { id: 't2', copies: 7 }],
    selectedTargetId: 't2'
  }
  const costs = scheduleCosts(schedule, { currencies: [{ id: 'main', yenPerUnit: 1.85 }] })
  check('完凸は7倍', Math.round(costs.pullsExpected / (r.expected * 7) * 100), 100)
}

// ============ 移行処理 ============
section('移行処理')
{
  // 同じ天井仕様のバナーは同じ枠にまとめ、最も進んだカウンターを引き継ぐ
  const pools = groupBannersIntoPools([
    { id: 'x1', name: 'A', pityMax: 90, costPerPull: 160, openingPity: 20 },
    { id: 'x2', name: 'B', pityMax: 90, costPerPull: 160, openingPity: 62 },
    { id: 'x3', name: '武器', pityMax: 80, costPerPull: 160, openingPity: 5 }
  ])
  check('天井仕様ごとに枠を分ける', pools.length, 2)
  check('最も進んだ値を採用', pools.find(p => p.pool.pityMax === 90).pool.openingPity, 62)

  // 2通貨制の課金は「取得」+「交換」に分解される
  const app = { purchaseCurrencyName: '展延源石', currencyPerPurchaseUnit: 75 }
  const conv = migratePurchase(
    { id: 'p1', appId: 'a1', date: '2026-08-01T00:00:00Z', amountYen: 10000, isFree: false, purchaseUnits: 193, currencyGained: 5025 },
    app
  )
  check('2通貨制は取得と交換に分解', [conv.acquisitions.length, conv.exchanges.length], [1, 1])
  check('課金額は取得側に残る', conv.acquisitions[0].amountYen, 10000)

  // ガチャ記録は用途「ガチャ」の消費になり、天井情報を保つ
  const pull = migratePull({ id: 'g1', appId: 'a1', bannerId: 'b1', date: '2026-08-03T00:00:00Z', pullCount: 10, currencySpent: 1600, outcome: 'lost', obtainedAtPull: 3 })
  check('ガチャは用途つきの消費に', pull.tag, 'ガチャ')
  check('天井情報を保つ', [pull.outcome, pull.obtainedAtPull], ['lost', 3])
}

// ============ プリセットの健全性 ============
section('プリセット')
{
  check('タイトル数', GAME_PRESETS.length, 23)

  const problems = []
  for (const g of GAME_PRESETS) {
    if (!g.name || !g.currencyName) problems.push(`${g.key}: 名称が欠けている`)
    if (!g.banners || g.banners.length === 0) problems.push(`${g.key}: バナー定義がない`)
    for (const b of g.banners || []) {
      const r = systemPulls(b.system)
      if (!Number.isFinite(r.expected)) problems.push(`${g.key}/${b.name}: 期待回数が計算できない`)
      if (r.expected < 0) problems.push(`${g.key}/${b.name}: 期待回数が負`)
    }
    // 副産物のidが重複していないか(通貨idの衝突は残高の混線を招く)
    const ids = [...(g.byproducts || []).map(b => b.id), 'main', 'purchase']
    if (new Set(ids).size !== ids.length) problems.push(`${g.key}: 通貨idが重複している`)
  }
  check('全プリセットが健全', problems, [])
}

console.log(`\n${passed} 件成功 / ${failed} 件失敗`)
process.exit(failed > 0 ? 1 : 0)
