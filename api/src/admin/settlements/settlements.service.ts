import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SQL, type Sql } from '../../shared/db/db.module';
import { SmsService } from '../../user/sms/sms.service';
import { SettlementCronService } from '../../cron/settlement-cron.service';
import { InboxService } from '../../shared/inbox/inbox.service';
import { PushService } from '../../shared/push/push.service';

/** 정산 미리보기에서 숨길 순수 E2E 테스트 계정 (실 상담 안 함). jackee=이상화는 실 상담사라 제외 안 함. */
const SETTLE_HIDDEN_TEST_ACCOUNTS = ['e2e_dual'];
/** 정산 대상 최소 정산예상금액(원). 미만은 미정산으로 계속 쌓여 다음 달 이월. (2026-07-09 사장님 지시) */
const SETTLE_MIN_AMOUNT = 10000;
/** 자동 상계로 회수 잔액이 0 이 되어 닫힌 회수건 표식 — 무효화 때 이 표식인 것만 다시 연다. */
const AUTO_RESOLVE_MEMO = '정산 자동 상계로 회수 완료';

/**
 * sample/adm/settlement_list.php (메뉴 350450 "정산이력") 정확 매핑.
 *
 *   FROM g5_point_end                    →  FROM settlement_monthly s
 *   JOIN g5_member (회원정보)            →  LEFT JOIN member m ON m.id = s.member_id
 *
 *   컬럼:
 *     mb_id         → m.mb_id (or s.mb_id)
 *     mb_name       → m.name
 *     mb_nick       → m.nickname
 *     mb_19         → m.free_royalty_pct  (무료R%)
 *     mb_20         → m.paid_royalty_pct  (유료R%)
 *     month         → s.month
 *     price_free    → s.price_free
 *     price_paid    → s.price_paid
 *     price_other   → s.price_other
 *     price_tot     → s.price_tot
 *     vat_amount    → s.vat_amount
 *     withholding_tax → s.withholding_tax
 *     reply_fee     → s.reply_fee
 *     price         → s.price
 *
 *   검색 (sfl=mb_id, like '%stx%')
 *   기간 (month between fr_yyyy-mm and to_yyyy-mm)
 */

export interface SettlementRow {
  id: number;
  no: number | null;
  member_id: number | null;
  mb_id: string | null;
  member_name: string | null;
  member_nickname: string | null;
  free_royalty_pct: number | null;
  paid_royalty_pct: number | null;
  bank_name: string | null;
  bank_holder: string | null;
  bank_account: string | null;
  month: string;
  kind: string | null;
  price_free: number;
  price_paid: number;
  price_other: number;
  price_tot: number;
  vat_amount: number;
  withholding_tax: number;
  reply_fee: number;
  price: number;
  early_payout_total: number;
  recovery_offset: number;
  wr_datetime: string | null;
  created_at: string;
  status: 'calculated' | 'paid' | 'voided';
  paid_at: string | null;
  paid_by_id: number | null;
  voided_at: string | null;
  voided_by_id: number | null;
  voided_by_name: string | null;
  void_reason: string | null;
}

export type SettlementSfl = 'mb_id' | 'kind';

export interface SettlementFilter {
  sfl?: SettlementSfl;
  stx?: string;
  fr_date?: string;
  to_date?: string;
  page?: number;
  limit?: number;
}

@Injectable()
export class SettlementsService {
  private readonly logger = new Logger(SettlementsService.name);

  constructor(
    @Inject(SQL) private readonly sql: Sql,
    private readonly sms: SmsService,
    private readonly settlementCron: SettlementCronService,
    private readonly inbox: InboxService,
    private readonly push: PushService,
  ) {}

  /**
   * 정산완료 알림 — 지급완료(paid)된 상담사에게 "정산금 입금 완료" 인앱 + FCM 푸시.
   *   관리자가 실제 통장 송금 후 [정산완료 알리기] 버튼으로 수동 발송.
   */
  async notifyPaid(settlementId: number): Promise<{ ok: true; notified: { push: boolean } }> {
    const rows = await this.sql<{ member_id: number | null; mb_id: string | null; month: string; price: number; status: string }[]>`
      SELECT member_id, mb_id, month, price, status FROM settlement_monthly WHERE id = ${settlementId} LIMIT 1
    `;
    const s = rows[0];
    if (!s) throw new NotFoundException('정산 내역을 찾을 수 없습니다.');
    if (s.status !== 'paid') throw new BadRequestException('정산완료(지급완료) 상태에서만 알릴 수 있습니다.');

    // member_id 없으면 mb_id 로 조회
    let memberId = s.member_id;
    if (memberId == null && s.mb_id) {
      const mr = await this.sql<{ id: number }[]>`SELECT id FROM member WHERE mb_id = ${s.mb_id} LIMIT 1`;
      memberId = mr[0]?.id ?? null;
    }
    if (memberId == null) throw new NotFoundException('상담사 회원을 찾을 수 없습니다.');

    // [2026-12-08] 회수 상계가 있으면 실제 입금액(실지급 − 상계)으로 알린다.
    const b = await this.payoutBreakdown(settlementId);
    const title = b.send > 0 ? '정산금이 입금되었습니다 💰' : '정산이 처리되었습니다';
    const content =
      (b.send > 0
        ? `${s.month} 정산금 ${b.send.toLocaleString()}원이 등록하신 계좌로 입금 처리되었습니다.`
        : `${s.month} 정산금은 전액 지난 중복 지급분 차감에 쓰여 이번 입금액은 없습니다.`) +
      this.offsetNote(b) +
      '\n수익금 내역에서 확인해 주세요.';

    let viaPush = false;
    try {
      const tokenRows = await this.sql<{ token: string }[]>`
        SELECT token FROM member_push_token
         WHERE member_id = ${memberId} AND is_active = TRUE AND token IS NOT NULL AND token <> ''
         LIMIT 10
      `;
      if (tokenRows.length > 0) {
        const r = await this.push.sendToTokens(tokenRows.map((t) => t.token), {
          title,
          body: b.send > 0
            ? `${s.month} 정산금 ${b.send.toLocaleString()}원이 입금 처리되었습니다.`
            : `${s.month} 정산금은 지난 중복 지급분 차감에 쓰였습니다.`,
          data: { type: 'settlement_paid', event_url: '/counselor/mypage/settlement/history' },
        });
        viaPush = r.ok && r.success > 0;
      }
    } catch (e) {
      this.logger.warn(`[notifyPaid] FCM 실패 settlementId=${settlementId}: ${e instanceof Error ? e.message : String(e)}`);
    }

    await this.inbox.record({
      memberId,
      code: 'settlement_paid',
      title,
      content,
      linkUrl: '/counselor/mypage/settlement/history',
      viaPush,
    });
    this.logger.log(`[notifyPaid] 정산완료 알림 member=${memberId} settlement=${settlementId} push=${viaPush}`);
    return { ok: true, notified: { push: viaPush } };
  }

  /**
   * 회원 1명 즉시 정산 — 미리보기 화면 [정산하기] 버튼.
   * [2026-06-10] cron 없이 사장님이 원할 때 회원별 직접 정산.
   *   1) 그 회원의 해당 월 정산 row 를 계산·생성(settleOne, status='calculated')
   *   2) 곧바로 markPaid (수익금 차감 + 지급완료 기록 + 선지급 settled 마킹 + 알림톡)
   * 이미 'paid' 면 중복 차단. 정산할 수익금이 0 이면 거부.
   */
  async settleNow(memberId: number, month: string, adminId: number, silent = false, backfill = false) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new BadRequestException('month=YYYY-MM');

    // [2026-06-14 사장님 지시] 진행 중인 이번 달/미래 달은 정산 불가.
    //   마감 전 달을 정산하면 아직 쌓이는 중인 적립분까지 조기 지급되어 부풀려진 금액이
    //   알림톡으로 나간다(#56: 전월 400원이 정상인데 당월 적립분까지 합쳐 10,053원 발송).
    //   정산 가능한 마지막 달 = 전월. 그 이후 달은 명시적으로 거부(어드민은 silent clamp 대신 명확한 안내).
    const maxMonth = this.maxSettleMonthKst();
    if (month > maxMonth) {
      throw new BadRequestException(
        `아직 마감되지 않은 ${month} 은 정산할 수 없습니다. 정산 가능한 마지막 달은 ${maxMonth} 입니다 ` +
        `(진행 중인 달은 마감 후 정산).`,
      );
    }

    const mrows = await this.sql<{ mb_id: string | null }[]>`
      SELECT mb_id FROM member WHERE id = ${memberId} AND role = 'counselor' LIMIT 1
    `;
    if (mrows.length === 0) throw new NotFoundException('상담사를 찾을 수 없습니다.');

    // 1) 계산 + calculated row 생성 (cron 산식 재사용 — 단건). 부수효과는 markPaid 가 수행.
    await this.settlementCron.runMonthly(month, false, mrows[0].mb_id ?? undefined);

    const srows = await this.sql<{ id: number; status: string; price_tot: number }[]>`
      SELECT id, status, price_tot FROM settlement_monthly
       WHERE member_id = ${memberId} AND month = ${month} LIMIT 1
    `;
    if (srows.length === 0 || Number(srows[0].price_tot) <= 0) {
      throw new BadRequestException('정산할 수익금이 없습니다.');
    }
    if (srows[0].status === 'paid') {
      throw new BadRequestException('이미 정산완료된 회원입니다.');
    }
    if (srows[0].status === 'voided') {
      throw new BadRequestException('무효화된 정산입니다. 새로 생성이 필요합니다.');
    }

    // 2) 즉시 지급완료 (차감 + is_settled + 선지급 settled + 회수 상계[backfill 아니면] + 알림톡[silent 아니면])
    return this.markPaid(srows[0].id, adminId, silent, backfill);
  }

  /**
   * 회원별 남은 회수액(미해결 회수건의 원금 − 지금까지 상계한 합).
   * [2026-12-08] 중복지급 회수는 따로 청구하지 않고 매달 실지급액에서 자동 상계한다.
   */
  private async recoveryRemainingByMember(): Promise<Map<number, number>> {
    const rows = await this.sql<{ member_id: number; remaining: string }[]>`
      SELECT r.member_id,
             SUM(r.amount - COALESCE((SELECT SUM(o.amount) FROM settlement_recovery_offset o
                                       WHERE o.recovery_id = r.id), 0))::text AS remaining
        FROM settlement_recovery r
       WHERE r.resolved_at IS NULL
       GROUP BY r.member_id
    `;
    const map = new Map<number, number>();
    for (const r of rows) {
      const v = Math.max(0, Number(r.remaining));
      if (v > 0) map.set(Number(r.member_id), v);
    }
    return map;
  }

  async findAll(filter: SettlementFilter) {
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 20)));
    const offset = (page - 1) * limit;

    const conds: ReturnType<Sql>[] = [];
    if (filter.stx) {
      const q = `%${filter.stx}%`;
      switch (filter.sfl) {
        case 'kind':
          conds.push(this.sql`s.kind = ${filter.stx}`);
          break;
        case 'mb_id':
        default:
          conds.push(this.sql`(s.mb_id ILIKE ${q} OR m.mb_id ILIKE ${q} OR m.name ILIKE ${q} OR m.nickname ILIKE ${q})`);
      }
    }
    if (filter.fr_date && filter.to_date) {
      // sample: month between substr(fr_date,0,7) and substr(to_date,0,7)
      conds.push(this.sql`s.month BETWEEN ${filter.fr_date.slice(0, 7)} AND ${filter.to_date.slice(0, 7)}`);
    } else if (filter.fr_date) {
      conds.push(this.sql`s.month >= ${filter.fr_date.slice(0, 7)}`);
    } else if (filter.to_date) {
      conds.push(this.sql`s.month <= ${filter.to_date.slice(0, 7)}`);
    }

    const whereClause = conds.length === 0
      ? this.sql``
      : conds.reduce(
          (acc, c, i) => (i === 0 ? this.sql`WHERE ${c}` : this.sql`${acc} AND ${c}`),
          this.sql``,
        );

    const items = await this.sql<SettlementRow[]>`
      SELECT
        s.id, s.no, s.member_id, s.mb_id, s.month, s.kind,
        s.price_free, s.price_paid, s.price_other, s.price_tot,
        s.vat_amount, s.withholding_tax, s.reply_fee, s.price,
        s.early_payout_total, s.recovery_offset,
        s.wr_datetime, s.created_at,
        s.status, s.paid_at, s.paid_by_id,
        s.voided_at, s.voided_by_id, s.void_reason,
        COALESCE(va.nickname, va.name, va.mb_id) AS voided_by_name,
        m.mb_id, m.name AS member_name, m.nickname AS member_nickname,
        m.free_royalty_pct, m.paid_royalty_pct,
        m.bank_name, m.bank_holder, m.bank_account
      FROM settlement_monthly s
      LEFT JOIN member m ON m.id = s.member_id OR m.mb_id = s.mb_id
      LEFT JOIN member va ON va.id = s.voided_by_id
      ${whereClause}
      ORDER BY s.wr_datetime DESC NULLS LAST, s.id DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const totalRows = await this.sql<{ cnt: string }[]>`
      SELECT count(*)::text AS cnt
      FROM settlement_monthly s
      LEFT JOIN member m ON m.id = s.member_id OR m.mb_id = s.mb_id
      ${whereClause}
    `;

    const sumRows = await this.sql<{
      total_price: string;
      total_price_tot: string;
      total_vat: string;
      total_withholding: string;
      total_reply_fee: string;
      total_offset: string;
    }[]>`
      SELECT
        COALESCE(SUM(s.recovery_offset) FILTER (WHERE s.status = 'paid'), 0)::text AS total_offset,
        COALESCE(SUM(s.price), 0)::text AS total_price,
        COALESCE(SUM(s.price_tot), 0)::text AS total_price_tot,
        COALESCE(SUM(s.vat_amount), 0)::text AS total_vat,
        COALESCE(SUM(s.withholding_tax), 0)::text AS total_withholding,
        COALESCE(SUM(s.reply_fee), 0)::text AS total_reply_fee
      FROM settlement_monthly s
      LEFT JOIN member m ON m.id = s.member_id OR m.mb_id = s.mb_id
      ${whereClause}
    `;

    return {
      items,
      total: Number(totalRows[0].cnt),
      page,
      limit,
      summary: {
        total_price: Number(sumRows[0].total_price),
        total_price_tot: Number(sumRows[0].total_price_tot),
        total_vat: Number(sumRows[0].total_vat),
        total_withholding: Number(sumRows[0].total_withholding),
        total_reply_fee: Number(sumRows[0].total_reply_fee),
        total_offset: Number(sumRows[0].total_offset),
      },
    };
  }

  /**
   * 정산 예정 미리보기 — 선택한 월의 전체 상담사 예상 정산액을 차감 없이 계산.
   * [2026-06-10] cron(매월 9일)을 기다리지 않고도 "이번 달 누가 얼마 받을지" 표로 확인.
   *
   * settleOne(cron) 과 동일 산식:
   *   정산예상   = 전달 말일까지 미정산 수익금(earning) 순액
   *   선지급차감 = 미정산 선지급(status='paid' AND settled_at IS NULL) 합
   *   실지급     = max(0, 정산예상 - 선지급) × (1 - 0.033)
   * 부수효과 0 (읽기 전용). 이미 정산 row 가 있으면 그 status 를 함께 표시.
   */
  async preview(month: string) {
    const endday = this.monthEndKst(month);
    const rows = await this.sql<{
      member_id: number;
      mb_id: string | null;
      name: string | null;
      nickname: string | null;
      settle_amount: string;
      early_payout: string;
      existing_status: 'calculated' | 'paid' | 'voided' | null;
      settlement_id: number | null;
      voided_at: string | null;
      voided_by_name: string | null;
      void_reason: string | null;
      bank_name: string | null;
      bank_holder: string | null;
      bank_account: string | null;
      sm_price_tot: number | null;
      sm_early: number | null;
      sm_withholding: number | null;
      sm_payout: number | null;
      sm_offset: number | null;
    }[]>`
      SELECT
        m.id AS member_id, m.mb_id, m.name, m.nickname,
        m.bank_name, m.bank_holder, m.bank_account,
        sm.price_tot AS sm_price_tot,
        sm.early_payout_total AS sm_early,
        sm.withholding_tax AS sm_withholding,
        COALESCE(sm.final_payout_amount, sm.price) AS sm_payout,
        sm.recovery_offset AS sm_offset,
        COALESCE((
          SELECT SUM(ph.earn_point) - SUM(ph.use_point)
            FROM point_history ph
           WHERE ph.member_id = m.id AND ph.balance_kind = 'earning'
             AND ph.is_settled = false AND ph.created_at < ${endday}
        ), 0)::text AS settle_amount,
        COALESCE((
          SELECT SUM(pr.requested_amount)
            FROM payout_request pr
           WHERE pr.counselor_id = m.id AND pr.status = 'paid' AND pr.settled_at IS NULL
        ), 0)::text AS early_payout,
        sm.status AS existing_status,
        sm.id AS settlement_id,
        sm.voided_at,
        sm.void_reason,
        COALESCE(va.nickname, va.name, va.mb_id) AS voided_by_name
      FROM member m
      LEFT JOIN settlement_monthly sm ON sm.member_id = m.id AND sm.month = ${month}
      LEFT JOIN member va ON va.id = sm.voided_by_id
      WHERE m.role = 'counselor' AND m.left_at IS NULL
    `;

    const recoveryMap = await this.recoveryRemainingByMember();

    const items = rows
      .map((r) => {
        const paid = r.existing_status === 'paid';
        let settleAmount: number;
        let early: number;
        let withholding: number;
        let price: number;
        let offset: number;
        if (paid) {
          // [2026-12-08] 지급완료 행은 다시 계산하면 이미 정산된 수익금이라 0 이 나온다 →
          //   정산 당시 기록된 값을 그대로 보여 줘야 「보낸 돈」 합계가 맞는다.
          settleAmount = Math.max(0, Number(r.sm_price_tot ?? 0));
          early = Number(r.sm_early ?? 0);
          withholding = Number(r.sm_withholding ?? 0);
          price = Number(r.sm_payout ?? 0);
          offset = Number(r.sm_offset ?? 0);
        } else {
          settleAmount = Math.max(0, Number(r.settle_amount));
          early = Number(r.early_payout);
          const net = Math.max(0, settleAmount - early);
          withholding = Math.floor(net * 0.033);
          price = net - withholding;
          // 회수 자동 상계 예정액 — [정산하기] 때 markPaid 가 같은 규칙(min(실지급, 남은 회수액))으로 실제 상계.
          offset = Math.min(price, recoveryMap.get(Number(r.member_id)) ?? 0);
        }
        return {
          member_id: r.member_id,
          mb_id: r.mb_id,
          member_name: r.name,
          member_nickname: r.nickname,
          settle_amount: settleAmount,      // 정산예상(원금)
          early_payout_total: early,        // 선지급 당겨감
          withholding_tax: withholding,     // 원천세 3.3%
          price,                            // 실지급액
          recovery_offset: offset,          // 회수 상계(중복지급 환수분 차감)
          send_amount: price - offset,      // 실제 통장 송금액
          recovery_remaining: recoveryMap.get(Number(r.member_id)) ?? 0, // 지금 남은 회수액(상계 전)
          status: r.existing_status ?? 'pending', // 정산 row 없으면 pending(미정산)
          settlement_id: r.settlement_id,
          voided_at: r.voided_at,
          voided_by_name: r.voided_by_name,
          void_reason: r.void_reason,
          bank_name: r.bank_name,
          bank_holder: r.bank_holder,
          bank_account: r.bank_account,
        };
      })
      // [2026-07-09 사장님 지시] 정산 대상 노출 규칙:
      //   ① 순수 E2E 테스트 계정(e2e_dual)은 실 상담 안 함 → 미리보기에서 숨김.
      //      (jackee=이상화는 실 상담사이므로 숨기지 않음.)
      //   ② 정산예상 1만원 이상만 대상으로 올림 — 미만은 미정산으로 계속 쌓여 다음 달 이월.
      //   단, 이미 이번 달 정산/무효 이력(settlement_id)이 있으면 금액과 무관하게 표시(재정산·알림용).
      .filter((x) => {
        if (x.mb_id && SETTLE_HIDDEN_TEST_ACCOUNTS.includes(x.mb_id)) return false;
        return x.settle_amount >= SETTLE_MIN_AMOUNT || x.settlement_id !== null;
      })
      .sort((a, b) => b.settle_amount - a.settle_amount);

    // 무효 행은 지급 대상이 아니라 합계에서 뺀다(표에는 남아 재정산 버튼을 보여 줌).
    const live = items.filter((x) => x.status !== 'voided');
    const paidItems = live.filter((x) => x.status === 'paid');
    const unpaidItems = live.filter((x) => x.status !== 'paid');
    const sum = (arr: typeof items, f: (x: (typeof items)[number]) => number) => arr.reduce((s, x) => s + f(x), 0);
    return {
      month,
      items,
      summary: {
        count: items.length,
        total_settle: sum(live, (x) => x.settle_amount),
        total_early_payout: sum(live, (x) => x.early_payout_total),
        total_withholding: sum(live, (x) => x.withholding_tax),
        total_price: sum(live, (x) => x.price),
        total_offset: sum(live, (x) => x.recovery_offset),     // 회수 상계 합
        total_send: sum(live, (x) => x.send_amount),           // 이번 달 통장으로 나갈 총액
        sent_count: paidItems.length,                          // 보냄(정산하기 누른 사람)
        sent_amount: sum(paidItems, (x) => x.send_amount),
        remaining_count: unpaidItems.length,                   // 남음(아직 안 보낸 사람)
        remaining_amount: sum(unpaidItems, (x) => x.send_amount),
      },
    };
  }

  /**
   * 중복지급 환수(회수) 대상 목록 — 미해결분.
   * [2026-09-09] 담당자가 정산하기 버튼을 누르지 않아 누적된 것처럼 보인 6월분이 2회 지급된 사고.
   *   상담사 포인트에서 차감하면 잔액이 마이너스가 되어 사기 저하 → 차감 대신 "받아낼 금액"만 기록.
   *   실제 회수(다음 정산 상쇄/협의)가 끝나면 [회수완료]로 마킹해 목록에서 내린다.
   */
  async recoveryTargets() {
    const rows = await this.sql<{
      id: number;
      member_id: number;
      mb_id: string | null;
      name: string | null;
      amount: number;
      reason: string | null;
      origin_month: string | null;
      created_at: string;
      bank_name: string | null;
      bank_holder: string | null;
      bank_account: string | null;
      offset_total: number;
    }[]>`
      SELECT r.id, r.member_id, m.mb_id, COALESCE(m.name, m.nickname) AS name,
             r.amount, r.reason, r.origin_month, r.created_at,
             m.bank_name, m.bank_holder, m.bank_account,
             COALESCE((SELECT SUM(o.amount) FROM settlement_recovery_offset o WHERE o.recovery_id = r.id), 0)::int
               AS offset_total
        FROM settlement_recovery r
        JOIN member m ON m.id = r.member_id
       WHERE r.resolved_at IS NULL
    `;
    // [2026-12-08] 남은 회수액 = 원금 − 지금까지 정산에서 자동 상계한 합. 0 이 되면 markPaid 가 자동으로 닫는다.
    const items = rows
      .map((x) => ({
        ...x,
        amount: Number(x.amount),
        offset_total: Number(x.offset_total),
        remaining: Math.max(0, Number(x.amount) - Number(x.offset_total)),
      }))
      .sort((a, b) => b.remaining - a.remaining);
    return {
      items,
      summary: {
        count: items.length,
        total_amount: items.reduce((s, x) => s + x.amount, 0),
        total_offset: items.reduce((s, x) => s + x.offset_total, 0),
        total_remaining: items.reduce((s, x) => s + x.remaining, 0),
      },
    };
  }

  /** 회수 대상 1건을 회수완료 처리 (상쇄/협의 완료). 정보 기록만, 돈 이동 없음. */
  async resolveRecovery(id: number, adminId: number, memo?: string) {
    const rows = await this.sql<{ id: number }[]>`
      UPDATE settlement_recovery
         SET resolved_at = now(), resolved_by = ${adminId}, resolved_memo = ${memo ?? null}
       WHERE id = ${id} AND resolved_at IS NULL
       RETURNING id
    `;
    if (rows.length === 0) throw new NotFoundException('이미 처리되었거나 없는 회수 건입니다.');
    return { ok: true, id };
  }

  /** KST 현재월 'YYYY-MM' (preview 기본값용). */
  currentMonthKst(): string {
    const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /**
   * 정산 row 를 "정산하기"(지급완료) 처리 — 사장님이 통장 송금 후 호출.
   *
   * [2026-06-10 정산 단순화] 차감을 cron→이 버튼으로 이동.
   *   settleOne(cron)은 계산만 하고(status='calculated'), 실제 수익금 차감은 여기서 한다.
   *   - earning_balance 에서 price_tot(정산예상=원금) 만큼 차감 (원천세는 회사가 세무서 납부분이라
   *     상담사 earning 에서는 원금 전체가 빠진다).
   *   - 정산 대상 earning 이력(전달 말일까지 미정산분)을 is_settled=true 로 마킹 → 다음 정산 중복 방지.
   *   - 미정산 선지급(payout) 도 settled_at 마킹.
   *   - [2026-12-08] 회수 자동 상계: 미해결 중복지급 회수건이 있으면 실지급액에서 남은 회수액만큼
   *     settlement_recovery_offset 에 기록하고(먼저 생긴 회수건부터), 0 이 된 회수건은 자동으로 닫는다.
   *     상담사 수익금(earning)은 건드리지 않는다. 실제 송금액 = 실지급액 − recovery_offset.
   *     backfill=true(이미 밖에서 전액 송금한 정산을 사후 기록)일 때는 상계하지 않는다.
   *   status 'calculated' → 'paid' 단방향. voided 는 마킹 불가.
   */
  async markPaid(id: number, adminId: number, silent = false, backfill = false) {
    const result = await this.sql.begin(async (tx) => {
      const rows = await tx<{
        member_id: number | null;
        mb_id: string | null;
        month: string;
        price_tot: number;
        payout: number | null;
        status: string;
      }[]>`
        SELECT member_id, mb_id, month, price_tot,
               COALESCE(final_payout_amount, price) AS payout, status
          FROM settlement_monthly WHERE id = ${id} FOR UPDATE
      `;
      if (rows.length === 0) throw new NotFoundException('정산 row 가 없습니다.');
      const row = rows[0];
      if (row.status === 'paid') throw new BadRequestException('이미 지급완료 상태입니다.');
      if (row.status === 'voided') throw new BadRequestException('무효화된 정산은 지급완료로 변경할 수 없습니다.');

      const memberId = row.member_id;
      const settleAmount = Math.max(0, Number(row.price_tot)); // 정산예상(원금) = 수익금 차감액

      if (memberId !== null && settleAmount > 0) {
        // 정산 대상 cutoff = 정산월 다음달 1일 00:00 KST (settleOne 의 range.endday 와 반드시 동일해야 함).
        const endday = this.monthEndKst(row.month);

        // 상담사 수익포인트(earning) lock & 차감. 회원 표면 잔액(free/paid)·member.point 는 무관.
        let ptRows = await tx<{ earning_balance: number }[]>`
          SELECT earning_balance FROM point WHERE member_id = ${memberId} FOR UPDATE
        `;
        if (ptRows.length === 0) {
          await tx`
            INSERT INTO point (member_id, free_balance, paid_balance, earning_balance, total_earned, total_used)
            VALUES (${memberId}, 0, 0, 0, 0, 0) ON CONFLICT (member_id) DO NOTHING
          `;
          ptRows = await tx<{ earning_balance: number }[]>`
            SELECT earning_balance FROM point WHERE member_id = ${memberId} FOR UPDATE
          `;
        }
        const earningBal = Number(ptRows[0].earning_balance);
        const balanceAfter = Math.max(0, earningBal - settleAmount);

        // 정산 차감 이력 (is_settled=true, balance_kind='earning', rel_table='settlement_monthly')
        await tx`
          INSERT INTO point_history
            (member_id, mb_id, content, earn_point, use_point, balance_after,
             rel_table, rel_id, rel_action, is_settled, actor_type, balance_kind)
          VALUES
            (${memberId}, ${row.mb_id}, ${row.month + '월 정산'}, 0, ${settleAmount}, ${balanceAfter},
             'settlement_monthly', ${String(id)}, ${row.month + '월 정기정산'}, true, 'admin', 'earning')
        `;

        await tx`
          UPDATE point SET
            earning_balance = GREATEST(earning_balance - ${settleAmount}, 0),
            total_used      = total_used + ${settleAmount},
            updated_at      = now()
          WHERE member_id = ${memberId}
        `;

        // 정산 대상 earning 이력 '정산됨' 마킹 (전달 말일까지 미정산분). 위 차감 이력은 created_at=now()
        // (정산월 다음달 이후)이라 endday cutoff 밖이므로 영향받지 않음.
        await tx`
          UPDATE point_history SET is_settled = true
           WHERE member_id = ${memberId}
             AND balance_kind = 'earning'
             AND is_settled = false
             AND created_at < ${endday}
        `;

        // 미정산 선지급 settled 마킹 (정산예상 계산 시 차감했으므로 다음 정산에서 중복 차감 방지)
        await tx`
          UPDATE payout_request SET settled_at = NOW()
           WHERE counselor_id = ${memberId}
             AND status = 'paid'
             AND settled_at IS NULL
        `;
      }

      // 회수 자동 상계 — 실지급액 한도 안에서, 먼저 생긴 미해결 회수건부터 남은 금액만큼.
      let offsetTotal = 0;
      const payout = Math.max(0, Number(row.payout ?? 0));
      if (!backfill && memberId !== null && payout > 0) {
        const recs = await tx<{ id: number; amount: number; offset_sum: string }[]>`
          SELECT r.id, r.amount,
                 COALESCE((SELECT SUM(o.amount) FROM settlement_recovery_offset o WHERE o.recovery_id = r.id), 0)::text
                   AS offset_sum
            FROM settlement_recovery r
           WHERE r.member_id = ${memberId} AND r.resolved_at IS NULL
           ORDER BY r.id
           FOR UPDATE OF r
        `;
        let left = payout;
        for (const rec of recs) {
          if (left <= 0) break;
          const remaining = Math.max(0, Number(rec.amount) - Number(rec.offset_sum));
          const take = Math.min(left, remaining);
          if (take > 0) {
            await tx`
              INSERT INTO settlement_recovery_offset (recovery_id, settlement_id, member_id, amount)
              VALUES (${rec.id}, ${id}, ${memberId}, ${take})
            `;
            left -= take;
            offsetTotal += take;
          }
          if (remaining - take <= 0) {
            await tx`
              UPDATE settlement_recovery
                 SET resolved_at = now(), resolved_by = ${adminId}, resolved_memo = ${AUTO_RESOLVE_MEMO}
               WHERE id = ${rec.id} AND resolved_at IS NULL
            `;
          }
        }
      }

      await tx`
        UPDATE settlement_monthly
           SET status = 'paid', paid_at = NOW(), paid_by_id = ${adminId}, recovery_offset = ${offsetTotal}
         WHERE id = ${id}
      `;
      return { memberId, settleAmount, offsetTotal, payout };
    });

    this.logger.log(
      `[markPaid] id=${id} member=${result.memberId} earning차감=${result.settleAmount} ` +
      `실지급=${result.payout} 회수상계=${result.offsetTotal} backfill=${backfill} admin=${adminId}`,
    );
    // 상담사에게 정산완료 알림톡 (실패해도 본 작업 안 막음 — void)
    //   [2026-09-09] silent=true 면 알림톡 생략 — 과거 미클릭 누적분을 조용히 정합화할 때 사용
    //   (중복/누적 금액이 상담사에게 잘못 발송되는 것 방지).
    if (!silent) void this.notifySettlementComplete(id).catch((e) => {
      this.logger.warn(`[notifySettlementComplete] id=${id}: ${e instanceof Error ? e.message : String(e)}`);
    });
    return {
      ok: true,
      id,
      status: 'paid',
      payout: result.payout,
      recovery_offset: result.offsetTotal,
      send_amount: result.payout - result.offsetTotal,
    };
  }

  /** 정산 1건의 실지급액 · 회수 상계 · 실제 송금액 · (그 회원의) 남은 회수액. 알림 문구용. */
  private async payoutBreakdown(settlementId: number) {
    const rows = await this.sql<{ member_id: number | null; payout: number; recovery_offset: number; remaining: string }[]>`
      SELECT s.member_id,
             COALESCE(s.final_payout_amount, s.price) AS payout,
             s.recovery_offset,
             COALESCE((
               SELECT SUM(r.amount - COALESCE((SELECT SUM(o.amount) FROM settlement_recovery_offset o
                                                WHERE o.recovery_id = r.id), 0))
                 FROM settlement_recovery r
                WHERE r.member_id = s.member_id AND r.resolved_at IS NULL
             ), 0)::text AS remaining
        FROM settlement_monthly s WHERE s.id = ${settlementId} LIMIT 1
    `;
    const r = rows[0];
    const payout = Number(r?.payout ?? 0);
    const offset = Number(r?.recovery_offset ?? 0);
    return { payout, offset, send: payout - offset, remaining: Math.max(0, Number(r?.remaining ?? 0)) };
  }

  /** 상계가 있으면 붙이는 설명 한 줄(알림함·푸시 공용). */
  private offsetNote(b: { offset: number; remaining: number }): string {
    if (b.offset <= 0) return '';
    return (
      `\n지난 중복 지급분 ${b.offset.toLocaleString()}원이 이번 정산금에서 차감되었습니다.` +
      (b.remaining > 0 ? ` (남은 차감 금액 ${b.remaining.toLocaleString()}원)` : ' (차감이 모두 끝났습니다)')
    );
  }

  /** 정산 가능한 마지막 달(KST 전월) 'YYYY-MM'. 이번 달/미래 달은 마감 전이라 정산 불가.
   *  settlement-cron.prevMonthKst 와 동일 산식. */
  private maxSettleMonthKst(): string {
    const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const prev = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth() - 1, 1));
    return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /** 'YYYY-MM' → 그 달 다음달 1일 00:00 KST 의 ISO (정산 cutoff). settlement-cron.monthRange.endday 와 동일. */
  private monthEndKst(month: string): string {
    const [y, m] = month.split('-').map((x) => Number(x));
    const endKst = new Date(Date.UTC(y, m, 1) - 9 * 60 * 60 * 1000);
    return endKst.toISOString();
  }

  /**
   * 정산완료 알림톡 발송 — 상담사에게 본인 정산 결과 통보.
   * BizM 템플릿: settlement_complete (사장님 신규 등록 필요, 카카오 검수 1~3일)
   * 변수: 상담사명 / 정산월 / 실지급액
   *
   * 템플릿 미등록 상태에서도 호출 → sms.service 가 template_not_found 로 reject + alimtalk_log 기록.
   * 사장님이 BizM 등록 + 검수 통과 후 자동 작동.
   */
  private async notifySettlementComplete(id: number): Promise<void> {
    const rows = await this.sql<{
      member_id: number | null;
      mb_id: string | null;
      month: string;
      price: number;
      phone: string | null;
      nickname: string | null;
      name: string | null;
    }[]>`
      SELECT s.member_id, s.mb_id, s.month, s.price, m.phone, m.nickname, m.name
        FROM settlement_monthly s
        LEFT JOIN member m ON m.id = s.member_id
       WHERE s.id = ${id}
       LIMIT 1
    `;
    const r = rows[0];
    if (!r) return;
    const displayName = (r.nickname || r.name || '상담사').trim();
    // [2026-12-08] 회수 상계가 있으면 실제 송금액(실지급 − 상계)으로 알리고, 상계 설명을 덧붙인다.
    //   알림톡 템플릿은 문구 고정(BizM 검수)이라 변수 '실지급액'에 실제 송금액만 넣고,
    //   송금액이 0원(전액 상계)이면 "0원 입금" 오해를 막기 위해 알림톡은 보내지 않는다(알림함에만 설명).
    const b = await this.payoutBreakdown(id);
    const sendAlimtalk = !!r.phone && b.send > 0;

    // 알림함 기록 (종모양) — phone 없어도 내역은 남김
    if (r.member_id) {
      await this.inbox.record({
        memberId: r.member_id,
        code: 'settlement',
        title: '정산이 완료되었습니다',
        content:
          (b.offset > 0
            ? `${r.month} 정산 실지급액 ${b.payout.toLocaleString()}원 중 실제 입금액은 ${b.send.toLocaleString()}원입니다.`
            : `${r.month} 정산 실지급액 ${b.payout.toLocaleString()}원이 처리되었습니다.`) + this.offsetNote(b),
        linkUrl: '/counselor/mypage/settlement/history',
        viaAlimtalk: sendAlimtalk,
      });
    }

    if (!r.phone) {
      this.logger.warn(`[notifySettlementComplete] phone 없음 id=${id} mb_id=${r.mb_id}`);
      return;
    }
    if (!sendAlimtalk) {
      this.logger.log(`[notifySettlementComplete] 전액 상계(송금 0원) → 알림톡 생략 id=${id}`);
      return;
    }
    await this.sms.sendAlimtalkByCode(
      'settlement_complete',
      r.phone,
      { 상담사명: displayName, 정산월: r.month, 실지급액: b.send.toLocaleString() },
      '정산 완료 안내',
    );
  }

  /**
   * 정산 row 를 무효화 — 사고/오정산 정정용. 사유 필수.
   * status 'calculated' 또는 'paid' → 'voided'. 한 번 voided 되면 되돌릴 수 없음.
   */
  async markVoided(id: number, adminId: number, reason: string) {
    const trimmedReason = (reason ?? '').trim();
    if (trimmedReason.length < 5) {
      throw new BadRequestException('무효화 사유는 5자 이상 작성해야 합니다.');
    }

    await this.sql.begin(async (tx) => {
      const rows = await tx<{
        member_id: number | null;
        mb_id: string | null;
        month: string;
        price_tot: number;
        status: string;
        paid_at: string | null;
      }[]>`
        SELECT member_id, mb_id, month, price_tot, status, paid_at
          FROM settlement_monthly WHERE id = ${id} FOR UPDATE
      `;
      if (rows.length === 0) throw new NotFoundException('정산 row 가 없습니다.');
      const row = rows[0];
      if (row.status === 'voided') throw new BadRequestException('이미 무효화 상태입니다.');

      // [2026-06-10] paid 였던 정산을 무효화하면 차감했던 수익금을 되돌린다.
      //   (calculated 상태는 아직 차감 전이므로 복구 불필요 — status 만 변경)
      if (row.status === 'paid' && row.member_id !== null && Number(row.price_tot) > 0) {
        const memberId = row.member_id;
        const settleAmount = Number(row.price_tot);
        const endday = this.monthEndKst(row.month);

        // 1) 차감 흔적(정산 차감 point_history) 제거
        await tx`
          DELETE FROM point_history
           WHERE rel_table = 'settlement_monthly' AND rel_id = ${String(id)} AND member_id = ${memberId}
        `;

        // 2) 수익금 복구 (차감분 되돌림)
        await tx`
          UPDATE point SET
            earning_balance = earning_balance + ${settleAmount},
            total_used      = GREATEST(total_used - ${settleAmount}, 0),
            updated_at      = now()
          WHERE member_id = ${memberId}
        `;

        // 3) 이 정산이 '정산됨' 마킹한 수익금 이력을 다시 '미정산'으로 복구.
        //    이 회원의 직전 paid 정산(더 이른 달)의 cutoff 이후 ~ 이 정산 cutoff 사이만 풀어
        //    이전 달 정산분까지 과도하게 풀리는 것을 방지.
        const prevPaid = await tx<{ month: string }[]>`
          SELECT month FROM settlement_monthly
           WHERE member_id = ${memberId} AND status = 'paid' AND month < ${row.month}
           ORDER BY month DESC LIMIT 1
        `;
        const lowerBound = prevPaid.length > 0 ? this.monthEndKst(prevPaid[0].month) : '1970-01-01T00:00:00.000Z';
        await tx`
          UPDATE point_history SET is_settled = false
           WHERE member_id = ${memberId}
             AND balance_kind = 'earning'
             AND is_settled = true
             AND (rel_table IS DISTINCT FROM 'settlement_monthly')
             AND created_at >= ${lowerBound}
             AND created_at <  ${endday}
        `;

        // 4) 이 정산이 'settled' 처리한 선지급을 다시 미정산으로 (다음 정산에서 재차감되도록)
        if (row.paid_at) {
          await tx`
            UPDATE payout_request SET settled_at = NULL
             WHERE counselor_id = ${memberId}
               AND status = 'paid'
               AND settled_at IS NOT NULL
               AND settled_at >= ${row.paid_at}
          `;
        }

        this.logger.log(`[markVoided] id=${id} member=${memberId} 수익금복구=${settleAmount} admin=${adminId}`);
      }

      // [2026-12-08] 이 정산에서 한 회수 상계를 되돌린다 — 상계 기록 삭제, 그 상계로 자동 종료된 회수건은 다시 연다.
      if (row.status === 'paid') {
        const undone = await tx<{ recovery_id: number }[]>`
          DELETE FROM settlement_recovery_offset WHERE settlement_id = ${id} RETURNING recovery_id
        `;
        const recIds = [...new Set(undone.map((u) => Number(u.recovery_id)))];
        if (recIds.length > 0) {
          await tx`
            UPDATE settlement_recovery
               SET resolved_at = NULL, resolved_by = NULL, resolved_memo = NULL
             WHERE id = ANY(${recIds}::int[]) AND resolved_memo = ${AUTO_RESOLVE_MEMO}
          `;
          this.logger.log(`[markVoided] id=${id} 회수상계 되돌림 recovery=${recIds.join(',')}`);
        }
      }

      await tx`
        UPDATE settlement_monthly
           SET status = 'voided', recovery_offset = 0,
               voided_at = NOW(),
               voided_by_id = ${adminId},
               void_reason = ${trimmedReason}
         WHERE id = ${id}
      `;
    });

    return { ok: true, id, status: 'voided' };
  }
}
