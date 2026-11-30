import { BadRequestException, Body, Controller, ForbiddenException, Get, Injectable, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { InjectModel, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsMongoId, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Model, Types, type HydratedDocument } from 'mongoose';
import { AccessService } from '../access/access';
import { UserId } from '../auth/auth.decorators';
import { User } from '../users/user.schema';
import { isRightAnswer } from './answers';
import { Course, Enrollment } from './course.schema';
import { BankItem, BankItemDocument, CHOICE_KINDS, Homework, Submission } from './homework.schema';

export const REPORT_REASONS = ['wrong-answer', 'unclear', 'other'] as const;
export const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;

/**
 * A learner's report that a homework or warm-up question is wrong (e.g. "everyone ___" with "were taking" as the
 * answer). Admins see open reports on the course's question bank and in Admin; fixing the question resolves them.
 */
@Schema({ collection: 'question_reports', timestamps: true })
export class QuestionReport {
  @Prop({ required: true, index: true }) courseId: string;
  @Prop({ required: true }) day: number;
  @Prop({ required: true, index: true }) user: string;
  @Prop({ enum: ['homework', 'warmup'], required: true }) source: string;
  /** The question bank item it came from ('' for questions made from the words, e.g. "what does this word mean"). */
  @Prop({ default: '', index: true }) bankId: string;
  /** What the learner saw: the question, its answer and the learner's answer. */
  @Prop({ default: '' }) type: string;
  @Prop({ default: '' }) word: string;
  @Prop({ required: true }) prompt: string;
  @Prop({ default: '' }) answer: string;
  @Prop({ default: '' }) yourAnswer: string;
  @Prop({ enum: REPORT_REASONS, default: 'wrong-answer' }) reason: string;
  @Prop({ default: '' }) note: string;
  @Prop({ enum: REPORT_STATUSES, default: 'open', index: true }) status: string;
}
export type QuestionReportDocument = HydratedDocument<QuestionReport>;
export const QuestionReportSchema = SchemaFactory.createForClass(QuestionReport);

export class ReportQuestionDto {
  @IsMongoId() courseId: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(365) day: number;
  @IsIn(['homework', 'warmup']) source: 'homework' | 'warmup';
  /** Homework: the question's number in the day's homework (0-based); the server takes the question from there. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(200) index?: number;
  /** Warm-up (made on the fly): the question as shown. */
  @IsOptional() @IsString() @MaxLength(1500) prompt?: string;
  @IsOptional() @IsString() @MaxLength(400) answer?: string;
  @IsOptional() @IsString() @MaxLength(80) type?: string;
  @IsOptional() @IsString() @MaxLength(80) word?: string;
  @IsOptional() @IsString() @MaxLength(400) yourAnswer?: string;
  @IsIn(REPORT_REASONS) reason: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class ReportQuery {
  @IsOptional() @IsMongoId() courseId?: string;
  @IsOptional() @IsIn(REPORT_STATUSES) status?: string;
}

export class ReportStatusDto {
  @IsIn(REPORT_STATUSES) status: string;
}

/** A bank item's question as it was before an owner's change (to find copies of it in homework made before bankId). */
type BankBefore = Pick<BankItem, 'prompt' | 'answer' | 'kind'>;

@Injectable()
export class QuestionReportsService {
  constructor(
    @InjectModel(QuestionReport.name) private readonly reports: Model<QuestionReport>,
    @InjectModel(Homework.name) private readonly homework: Model<Homework>,
    @InjectModel(Submission.name) private readonly submissions: Model<Submission>,
    @InjectModel(BankItem.name) private readonly bank: Model<BankItem>,
    @InjectModel(Course.name) private readonly courses: Model<Course>,
    @InjectModel(Enrollment.name) private readonly enrollments: Model<Enrollment>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly access: AccessService
  ) {}

  /** The bank item a question was made from: its id when known, else the course's item with the same sentence. */
  private async bankIdOf(courseId: string, prompt: string, bankId?: string): Promise<string> {
    if (bankId) return bankId;
    const b = await this.bank.findOne({ courseId, prompt }, { _id: 1 }).lean();
    return b ? String(b._id) : '';
  }

  /** A learner reports a question of a day they can see (homework: only after handing it in, so answers are known). */
  async create(user: string, dto: ReportQuestionDto) {
    const admin = await this.access.isAdmin(user);
    if (!admin && !(await this.enrollments.exists({ user, courseId: dto.courseId }))) throw new ForbiddenException('Join the course first.');
    let q: { type: string; word: string; prompt: string; answer: string; yourAnswer: string; bankId: string };
    if (dto.source === 'homework') {
      const hw = await this.homework.findOne({ courseId: dto.courseId, day: dto.day }).lean();
      const s = await this.submissions.findOne({ courseId: dto.courseId, day: dto.day, user, submittedAt: { $ne: null } }).lean();
      const hq = dto.index !== undefined ? hw?.questions[dto.index] : undefined;
      if (!hq || !s) throw new BadRequestException('Hand in the homework before reporting one of its questions.');
      q = { type: hq.type, word: hq.word, prompt: hq.prompt, answer: hq.answer, yourAnswer: s.answers[dto.index!] ?? '', bankId: await this.bankIdOf(dto.courseId, hq.prompt, hq.bankId) };
    } else {
      if (!dto.prompt?.trim()) throw new BadRequestException('Which question?');
      q = {
        type: dto.type ?? '', word: dto.word ?? '', prompt: dto.prompt.trim(), answer: dto.answer ?? '', yourAnswer: dto.yourAnswer ?? '',
        bankId: await this.bankIdOf(dto.courseId, dto.prompt.trim())
      };
    }
    // One open report per learner and question: reporting again updates it.
    const r = await this.reports.findOneAndUpdate(
      { user, courseId: dto.courseId, prompt: q.prompt, status: 'open' },
      { $set: { ...q, day: dto.day, source: dto.source, reason: dto.reason, note: (dto.note ?? '').trim() }, $setOnInsert: { user, courseId: dto.courseId, status: 'open' } },
      { upsert: true, returnDocument: 'after' }
    );
    return { id: String(r!._id), status: r!.status };
  }

  /** Prompts of the questions I reported in a course day (to show "Reported" on them). */
  async mine(user: string, courseId: string, day: number): Promise<Set<string>> {
    const list = await this.reports.find({ user, courseId, day }, { prompt: 1 }).lean();
    return new Set(list.map((r) => r.prompt));
  }

  /** Admin: reports (open by default), newest first, with the course's title and the learner's name. */
  async list(user: string, q: ReportQuery) {
    await this.access.requireAdmin(user, 'Only an admin can see question reports.');
    const filter: Record<string, unknown> = { status: q.status ?? 'open' };
    if (q.courseId) filter.courseId = q.courseId;
    const list = await this.reports.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    const courses = new Map((await this.courses.find({ _id: { $in: [...new Set(list.map((r) => r.courseId))] } }, { title: 1 }).lean()).map((c) => [String(c._id), c.title]));
    const users = new Map((await this.users.find({ _id: { $in: [...new Set(list.map((r) => r.user))].filter((x) => Types.ObjectId.isValid(x)) } }, { name: 1, email: 1 }).lean()).map((u) => [String(u._id), u.name || u.email]));
    return list.map((r) => ({
      id: String(r._id), courseId: r.courseId, course: courses.get(r.courseId) ?? '', day: r.day, source: r.source, bankId: r.bankId,
      type: r.type, word: r.word, prompt: r.prompt, answer: r.answer, yourAnswer: r.yourAnswer, reason: r.reason, note: r.note,
      status: r.status, by: users.get(r.user) ?? 'A learner', at: (r as { createdAt?: Date }).createdAt?.getTime() ?? null
    }));
  }

  async setStatus(user: string, id: string, status: string) {
    await this.access.requireAdmin(user, 'Only an admin can change question reports.');
    const r = await this.reports.findByIdAndUpdate(id, { $set: { status } }, { new: true }).lean();
    if (!r) throw new NotFoundException('Report not found.');
    return { id, status: r.status };
  }

  async openCount(): Promise<number> {
    return this.reports.countDocuments({ status: 'open' });
  }

  /** Open reports of a course's bank items, by bank item id (for the owner's question list). */
  async openByBank(courseId: string): Promise<Map<string, { id: string; reason: string; note: string; yourAnswer: string }[]>> {
    const list = await this.reports.find({ courseId, status: 'open', bankId: { $ne: '' } }, { bankId: 1, reason: 1, note: 1, yourAnswer: 1 }).lean();
    const out = new Map<string, { id: string; reason: string; note: string; yourAnswer: string }[]>();
    for (const r of list) out.set(r.bankId, [...(out.get(r.bankId) ?? []), { id: String(r._id), reason: r.reason, note: r.note, yourAnswer: r.yourAnswer }]);
    return out;
  }

  /** The owner fixed (or rejected) a bank item: its open reports are resolved. */
  async resolveBank(bankId: string): Promise<void> {
    await this.reports.updateMany({ bankId, status: 'open' }, { $set: { status: 'resolved' } });
  }

  /**
   * An owner changed a bank item: homework already made with it (frozen once someone handed it in) gets the new
   * question, and handed-in answers to it are marked again (score updated), so a fixed answer key counts for everyone.
   */
  async syncBankItem(item: BankItemDocument, before: BankBefore): Promise<{ homework: number; regraded: number }> {
    const id = String(item._id);
    const hws = await this.homework.find({ courseId: item.courseId, $or: [{ 'questions.bankId': id }, { 'questions.prompt': before.prompt }] });
    let homework = 0, regraded = 0;
    for (const hw of hws) {
      const idx = hw.questions.map((q, i) => ((q.bankId === id || (!q.bankId && q.prompt === before.prompt && q.answer === before.answer && q.type === before.kind)) ? i : -1)).filter((i) => i >= 0);
      if (!idx.length) continue;
      // Only these questions are set (saving the whole homework would check every question again, e.g. dictation ones
      // with no prompt).
      const set: Record<string, unknown> = {};
      for (const i of idx) {
        const p = 'questions.' + i + '.';
        Object.assign(set, { [p + 'prompt']: item.prompt, [p + 'answer']: item.answer, [p + 'accept']: item.accept, [p + 'explain']: item.explain, [p + 'tense']: item.tense, [p + 'bankId']: id });
        if (CHOICE_KINDS.includes(item.kind)) set[p + 'choices'] = [...item.choices].sort(() => Math.random() - 0.5);
      }
      await this.homework.updateOne({ _id: hw._id }, { $set: set });
      homework++;
      const subs = await this.submissions.find({ courseId: hw.courseId, day: hw.day, submittedAt: { $ne: null } }).lean();
      for (const s of subs) {
        const results = [...s.results];
        for (const i of idx) results[i] = isRightAnswer(s.answers[i] ?? '', item.answer, item.accept);
        if (results.every((r, i) => r === s.results[i])) continue;
        const correct = results.filter(Boolean).length;
        const raw = s.total ? Math.round((correct / s.total) * 100) : 0;
        await this.submissions.updateOne({ _id: s._id }, { $set: { results, correct, raw, score: Math.round((raw * s.penalty) / 100) } });
        regraded++;
      }
    }
    return { homework, regraded };
  }
}

@ApiTags('courses')
@ApiBearerAuth()
@Controller('question-reports')
export class QuestionReportsController {
  constructor(private readonly reports: QuestionReportsService) {}

  /** A learner reports a homework or warm-up question. */
  @Post() create(@UserId() user: string, @Body() dto: ReportQuestionDto) { return this.reports.create(user, dto); }
  /** Admin: reports, open ones by default. */
  @Get() list(@UserId() user: string, @Query() q: ReportQuery) { return this.reports.list(user, q); }
  @Patch(':id') setStatus(@UserId() user: string, @Param('id') id: string, @Body() dto: ReportStatusDto) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Report not found.');
    return this.reports.setStatus(user, id, dto.status);
  }
}
