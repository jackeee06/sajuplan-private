import { test, expect } from '@playwright/test'

/**
 * [정산 합계 + 회수 자동 차감 2026-12-08] 읽기 전용 검증 (버튼은 누르지 않음).
 *
 * 1) 미리보기 표 맨 아래 「합계」 줄이 있고, 금액이 API summary.total_send(이번 달 송금 총액)와 같다.
 * 2) 「보냄 / 남음」 진행 칩이 보인다.
 * 3) 「이번 달 송금 총액」 칩이 보인다.
 * 4) 회수 대상 패널이 「원래 금액 · 차감된 금액 · 남은 금액」 3칸으로 보인다(대상이 있을 때만).
 * 5) 송금 총액 = 실지급 합계 − 회수 차감 합계 (계산 일치).
 */

test.describe.configure({ retries: 0 })

test('정산 미리보기 — 합계 줄 · 보냄/남음 · 회수 차감 표시', async ({ page }) => {
  // 정산 메뉴는 열자마자 미리보기(전달)가 기본 화면이다(2026-09-09~).
  const [prevResp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/admin/settlements/preview') && r.request().method() === 'GET', {
      timeout: 30_000,
    }),
    page.goto('/mng/settlements'),
  ]).catch(() => [null] as const)
  if (!prevResp) {
    if (page.url().includes('/mng/login')) {
      console.log('[SKIP] admin 세션 없음')
      test.skip()
      return
    }
    throw new Error('미리보기 API 응답을 받지 못함')
  }
  await expect(page.getByRole('heading', { name: '정산 현황' })).toBeVisible()
  expect(prevResp.ok()).toBeTruthy()
  const prev = await prevResp.json()
  const sum = prev.summary as {
    count: number
    total_price: number
    total_offset: number
    total_send: number
    sent_count: number
    remaining_count: number
  }
  console.log('[API] summary', JSON.stringify(sum))

  // 5) 계산 일치
  expect(sum.total_send).toBe(sum.total_price - sum.total_offset)
  // 줄마다 송금액 = 실지급 − 상계, 상계는 실지급을 넘지 않음
  for (const it of prev.items as Array<{ price: number; recovery_offset: number; send_amount: number }>) {
    expect(it.recovery_offset).toBeLessThanOrEqual(it.price)
    expect(it.send_amount).toBe(it.price - it.recovery_offset)
  }

  if (sum.count === 0) {
    console.log('[INFO] 이번 달 정산 대상 없음 — 합계 줄 검사 생략')
    return
  }

  // 1) 합계 줄
  const totalRow = page.getByTestId('settle-total-row')
  await expect(totalRow).toBeVisible({ timeout: 15_000 })
  await expect(totalRow).toContainText(`합계 ${sum.count}명`)
  await expect(totalRow).toContainText(`${sum.total_send.toLocaleString('ko-KR')}원`)
  console.log('[OK] 합계 줄', sum.total_send)

  // 2) 보냄/남음
  const progress = page.getByTestId('settle-progress')
  await expect(progress).toBeVisible()
  await expect(progress).toContainText('보냄')
  await expect(progress).toContainText(sum.remaining_count > 0 ? '남음' : '모두 마쳤습니다')

  // 3) 송금 총액 칩
  await expect(page.getByText('이번 달 송금 총액')).toBeVisible()

  // 4) 회수 대상 패널
  const panel = page.locator('div', { hasText: '💸 회수 대상' }).last()
  if (await panel.count()) {
    await expect(page.locator('th', { hasText: '차감된 금액' })).toBeVisible()
    await expect(page.locator('th', { hasText: '남은 금액' })).toBeVisible()
    console.log('[OK] 회수 대상 패널 3칸')
  }

  await page.screenshot({ path: 'test-results/133-settlement-total.png', fullPage: true })
})
