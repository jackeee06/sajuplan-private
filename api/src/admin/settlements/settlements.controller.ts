import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard, type AuthedRequest } from '../auth/admin-auth.guard';
import { SettlementsService } from './settlements.service';
import type { SettlementFilter, SettlementSfl } from './settlements.service';

const ALLOWED_SFLS: SettlementSfl[] = ['mb_id', 'kind'];

@Controller('admin/settlements')
@UseGuards(AdminAuthGuard)
export class SettlementsController {
  constructor(private readonly settlementsService: SettlementsService) {}

  /** 정산 예정 미리보기 — 선택 월의 전체 상담사 예상 정산액 (차감 없음). */
  @Get('preview')
  preview(@Query('month') month?: string) {
    const m = month && /^\d{4}-\d{2}$/.test(month)
      ? month
      : this.settlementsService.currentMonthKst();
    return this.settlementsService.preview(m);
  }

  /** 중복지급 환수(회수) 대상 목록 — 정산 미리보기 상단 패널용. */
  @Get('recovery-targets')
  recoveryTargets() {
    return this.settlementsService.recoveryTargets();
  }

  /** 회수 대상 1건 회수완료 처리 (상쇄/협의 완료 표시). */
  @Patch('recovery/:id/resolve')
  resolveRecovery(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { memo?: string },
    @Req() req: AuthedRequest,
  ) {
    return this.settlementsService.resolveRecovery(id, req.admin.sub, body.memo);
  }

  @Get()
  list(@Query() q: Record<string, string>) {
    const sfl = ALLOWED_SFLS.includes(q.sfl as SettlementSfl) ? (q.sfl as SettlementSfl) : undefined;
    const filter: SettlementFilter = {
      sfl,
      stx: q.stx || undefined,
      fr_date: q.fr_date || undefined,
      to_date: q.to_date || undefined,
      page: q.page ? Number(q.page) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
    };
    return this.settlementsService.findAll(filter);
  }

  /** 회원 1명 즉시 정산 — 미리보기 [정산하기]. 계산+생성+차감+지급완료 한 번에. */
  @Post(':memberId/settle-now')
  settleNow(
    @Param('memberId', ParseIntPipe) memberId: number,
    @Query('month') month: string | undefined,
    @Query('silent') silent: string | undefined,
    @Req() req: AuthedRequest,
    @Query('backfill') backfill?: string,
  ) {
    const m = month && /^\d{4}-\d{2}$/.test(month)
      ? month
      : this.settlementsService.currentMonthKst();
    // silent=true → 정산완료 알림톡 생략(과거 누적분 조용히 정합화용)
    // backfill=true → 이미 밖에서 전액 송금한 정산을 사후 기록 — 회수 자동 상계를 하지 않는다(2026-12-08)
    return this.settlementsService.settleNow(memberId, m, req.admin.sub, silent === 'true', backfill === 'true');
  }

  /** 정산 지급완료 마킹 — 사장님 통장 송금 후. */
  @Patch(':id/mark-paid')
  markPaid(@Param('id', ParseIntPipe) id: number, @Req() req: AuthedRequest) {
    return this.settlementsService.markPaid(id, req.admin.sub);
  }

  /** 정산 무효화 — 사고 정정. 사유 필수 (5자 이상). */
  @Patch(':id/mark-voided')
  markVoided(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { reason?: string },
    @Req() req: AuthedRequest,
  ) {
    return this.settlementsService.markVoided(id, req.admin.sub, body.reason ?? '');
  }

  /** 정산완료 알리기 — 지급완료 상담사에게 인앱 + FCM 푸시 알림. */
  @Post(':id/notify-paid')
  notifyPaid(@Param('id', ParseIntPipe) id: number) {
    return this.settlementsService.notifyPaid(id);
  }
}
