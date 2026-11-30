import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ProfileService } from '../profile/profile.service';
import { Course, CourseDocument } from './course.schema';
import { CourseWordsService } from './course-words';
import { BankItemDto, GenerateQuestionsDto, UpdateBankItemDto } from './courses.dto';
import { Dialogue, aiDialogue, cleanDialogue, dayWordProblem } from './dialogue';
import { BankItem, BankItemDocument, BankStatus, CHOICE_KINDS, QUESTION_KINDS, TENSE_KINDS, WORD_KINDS } from './homework.schema';
import { containsWord } from '../practice/sentence-grade';
import { TENSES, TENSE_LABEL, Tense, TenseDraft, aiRecap, aiTenseQuestions, templateQuestions } from './tense';
import { SentenceGrammarService } from './sentence-grammar';
import { fullSentence, sentenceKey } from './sentence-rules';
import { questionFrom, SentenceBankService } from '../sentence-bank/sentence-bank';
import { AccessService } from '../access/access';
import { agreementProblem, fixAgreement } from './agreement';
import { QuestionReportsService } from './question-reports';

const shuffle = <T,>(a: T[]): T[] => a.map((x) => [Math.random(), x] as const).sort((p, q) => p[0] - q[0]).map(([, x]) => x);

/** How many earlier words the recap story may use. */
const RECAP_WORDS = 12;

/**
 * A word question's answer is the word or a form of it (legs, rode). Long words are checked by their stem; short ones
 * (leg, buy) can't be, so they must at least start with the same letter — "hand" for "leg" is refused.
 */
function isWordForm(answer: string, word: string): boolean {
  const w = word.trim().toLowerCase();
  return containsWord(answer, word) && (w.length > 4 || w.includes(' ') || answer.trim().toLowerCase().startsWith(w[0]));
}

@Injectable()
export class QuestionsService {
  constructor(
    @InjectModel(Course.name) private readonly courses: Model<Course>,
    @InjectModel(BankItem.name) private readonly bank: Model<BankItem>,
    private readonly config: ConfigService,
    private readonly profile: ProfileService,
    private readonly grammar: SentenceGrammarService,
    private readonly sentenceBank: SentenceBankService,
    private readonly access: AccessService,
    private readonly courseWords: CourseWordsService,
    private readonly reports: QuestionReportsService
  ) {}

  private async owned(user: string, id: string): Promise<CourseDocument> {
    const c = await this.courses.findById(id);
    if (!c) throw new NotFoundException('Course not found.');
    await this.access.requireAdmin(user, 'Only an admin can manage course questions.');
    return c;
  }

  private checkDay(c: CourseDocument, day: number) {
    if (!Number.isInteger(day) || day < 1 || day > c.totalDays) throw new BadRequestException('Day must be between 1 and ' + c.totalDays + '.');
  }

  view(q: BankItemDocument) {
    return {
      id: String(q._id), day: q.day, kind: q.kind, word: q.word, tense: q.tense, tenseLabel: TENSE_LABEL[q.tense as Tense] ?? '',
      prompt: q.prompt, choices: q.choices, answer: q.answer, accept: q.accept, explain: q.explain, source: q.source, status: q.status, stale: !!q.stale,
      ...(q.kind === 'dialogue' ? { data: q.data } : {})
    };
  }

  /** Checks a question's shape: one blank, and for multiple choice 4 different choices including the answer. */
  private validate(kind: string, prompt: string, choices: string[], answer: string, word = '') {
    if (kind === 'dialogue') return; // checked by cleanDialogue
    if (kind === 'recap') {
      if (!prompt.trim()) throw new BadRequestException('The recap story is empty.');
      return;
    }
    if ((prompt.match(/___/g) ?? []).length !== 1) throw new BadRequestException('The sentence needs exactly one blank (___).');
    if (!answer.trim()) throw new BadRequestException('The answer is empty.');
    if (TENSE_KINDS.includes(kind)) {
      const agree = agreementProblem(prompt, answer);
      if (agree) throw new BadRequestException(agree);
    }
    if (CHOICE_KINDS.includes(kind) && (new Set(choices.map((c) => c.trim().toLowerCase())).size !== 4 || !choices.includes(answer))) {
      throw new BadRequestException('Multiple choice needs 4 different choices, one of them the answer.');
    }
    // Word fill: the blank is the vocabulary word itself (or a form of it, e.g. legs, rode).
    if (WORD_KINDS.includes(kind) && /___\s*\([^)]*\)/.test(prompt)) {
      throw new BadRequestException('A word question has no hint in brackets after ___ — the blank is the word itself.');
    }
    if (WORD_KINDS.includes(kind) && word && !isWordForm(answer, word)) {
      throw new BadRequestException('For a word question, the answer must be “' + word + '” (or a form of it), not “' + answer.trim() + '”.');
    }
  }

  /** The owner's bank: every item, or one day's. */
  async list(user: string, id: string, day?: number) {
    await this.owned(user, id);
    const items = await this.bank.find({ courseId: id, ...(day ? { day } : {}) }).sort({ day: 1, createdAt: 1 });
    // Learners' open reports on each question.
    const reported = await this.reports.openByBank(id);
    return items.map((q) => ({ ...this.view(q), reports: reported.get(String(q._id)) ?? [] }));
  }

  /** Per-day counts for the owner's editor. */
  async counts(courseId: string): Promise<Map<number, { pending: number; approved: number }>> {
    const rows = await this.bank.aggregate<{ _id: { day: number; status: string }; n: number }>([
      { $match: { courseId, status: { $in: ['pending', 'approved'] } } },
      { $group: { _id: { day: '$day', status: '$status' }, n: { $sum: 1 } } }
    ]);
    const m = new Map<number, { pending: number; approved: number }>();
    for (const r of rows) {
      const c = m.get(r._id.day) ?? { pending: 0, approved: 0 };
      c[r._id.status as 'pending' | 'approved'] = r.n;
      m.set(r._id.day, c);
    }
    return m;
  }

  /**
   * Writes tense questions for a day's words (and a recap story of the earlier days' words) with AI,
   * using one of the owner's daily AI generations. Without AI, verbs get built-in template questions.
   * Everything new waits for the owner's approval.
   */
  async generate(user: string, id: string, day: number, dto: GenerateQuestionsDto) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const days = c.toObject().days;
    // With their library details (the part of speech decides which words get built-in questions).
    const words = await this.courseWords.day(c, day);
    if (!words.length) throw new BadRequestException('Add words to day ' + day + ' first.');
    const tenses = (dto.tenses?.length ? dto.tenses : TENSES) as Tense[];
    const perWord = dto.perWord ?? 2;
    const earlier = days.filter((d) => d.day < day).flatMap((d) => d.words.map((w) => w.word)).slice(-RECAP_WORDS);

    // Other courses' approved questions for these words first: only the words still short of perWord go to AI.
    const reused = dto.reuse ? await this.reusable(id, day, words.map((w) => w.word), tenses, perWord) : [];
    const short = new Set(words.map((w) => w.word).filter((w) => reused.filter((r) => r.word.toLowerCase() === w.toLowerCase()).length < perWord));
    if (dto.reuse && !short.size) {
      await this.copyQuestions(id, day, reused, 'pending');
      return { source: 'course' as const, aiProblem: '' as const, missing: [] as string[], reused: reused.length, added: reused.length, quota: await this.profile.dailyStatus(user, 'courseAi'), items: await this.list(user, id, day) };
    }

    let drafts: TenseDraft[] = [];
    let recap: { text: string; vi: string } | null = null;
    let source: 'ai' | 'template' = 'template';
    /** Why AI wasn't used: no key on the server, or the call failed. */
    let aiProblem: 'off' | 'failed' | '' = '';
    const key = this.config.get<string>('ANTHROPIC_API_KEY');
    const model = this.config.get<string>('ANTHROPIC_MODEL', 'claude-haiku-4-5');
    const list = words.map((w) => w.word).filter((w) => !dto.reuse || short.has(w));
    if (key) {
      // Admins build the courses: their course AI isn't capped per day (tokens are still counted in the audit log).
      const admin = await this.access.isAdmin(user);
      if (!admin) {
        const { used, limit } = await this.profile.dailyStatus(user, 'courseAi');
        if (used >= limit) {
          throw new HttpException({ statusCode: 429, error: 'Daily limit reached', message: 'You’ve used your ' + limit + ' AI generations for today. Try again tomorrow, or write questions by hand.' }, HttpStatus.TOO_MANY_REQUESTS);
        }
        await this.profile.assertTokens(user);
      }
      const ai = await aiTenseQuestions(list, earlier, tenses, perWord, key, model);
      if (ai && ai.questions.length) {
        if (!admin) await this.profile.useDaily(user, 'courseAi', { checkTokens: false });
        drafts = ai.questions;
        recap = ai.recap;
        source = 'ai';
        // AI sometimes skips a word (long lists): one more call just for the words it left out.
        const got = new Set(drafts.map((d) => d.word.toLowerCase()));
        const left = list.filter((w) => !got.has(w.toLowerCase()));
        if (left.length) {
          const more = await aiTenseQuestions(left, [], tenses, perWord, key, model);
          if (more?.questions.length) drafts = [...drafts, ...more.questions];
        }
      } else aiProblem = 'failed';
    } else aiProblem = 'off';
    if (source === 'template') {
      drafts = words.filter((w) => w.pos === 'Verb' && (!dto.reuse || short.has(w.word))).flatMap((w) => templateQuestions(w.word, tenses, perWord));
      if (!drafts.length && !reused.length) {
        throw new UnprocessableEntityException((aiProblem === 'off' ? 'AI isn’t set up on the server' : 'AI couldn’t write questions right now')
          + ', and built-in questions only work for verbs (day ' + day + ' has none). Try again later, or write / import questions.');
      }
    }
    // "everyone ___" takes a singular verb: AI sometimes writes "were taking"; such answers are made singular.
    drafts = drafts.map((d) => (TENSE_KINDS.includes(d.kind) ? fixAgreement(d) : d));
    const covered = new Set([...drafts, ...reused].map((d) => d.word.toLowerCase()));
    const missing = list.filter((w) => !covered.has(w.toLowerCase()));

    const docs: Partial<BankItem>[] = drafts.map((d) => ({ courseId: id, day, kind: d.kind, word: d.word, tense: d.tense, prompt: d.prompt, choices: d.choices, answer: d.answer, accept: d.accept, explain: d.explain, source, status: 'pending' }));
    if (recap) {
      await this.bank.deleteMany({ courseId: id, day, kind: 'recap', status: 'pending' });
      docs.push({ courseId: id, day, kind: 'recap', word: '', tense: '', prompt: recap.text, explain: recap.vi, choices: [], answer: '', accept: [], source, status: 'pending' });
    }
    await this.bank.insertMany(docs);
    if (reused.length) await this.copyQuestions(id, day, reused, 'pending');
    // The grammar of each sentence (answer in place), for "Grammar" after answering. Optional: never blocks the questions.
    await this.grammar.save(drafts.map((d) => ({ text: fullSentence({ type: d.kind, prompt: d.prompt, answer: d.answer }), tense: d.tense, parts: d.parts, explain: d.explain, source }))).catch(() => undefined);
    return { source, aiProblem, missing, reused: reused.length, added: docs.length + reused.length, quota: await this.profile.dailyStatus(user, 'courseAi'), items: await this.list(user, id, day) };
  }

  /** Has AI write a listening dialogue with the day's words (waits for approval; uses one daily AI generation). */
  async generateDialogue(user: string, id: string, day: number, skipIfExists = false) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const words = c.days.find((d) => d.day === day)?.words ?? [];
    if (!words.length) throw new BadRequestException('Add words to day ' + day + ' first.');
    if (skipIfExists && (await this.bank.exists({ courseId: id, day, kind: 'dialogue', status: { $ne: 'rejected' } }))) {
      return { skipped: true, quota: await this.profile.dailyStatus(user, 'courseAi'), items: await this.list(user, id, day) };
    }
    const key = this.config.get<string>('ANTHROPIC_API_KEY');
    if (!key) throw new UnprocessableEntityException('AI isn’t set up on the server. Write the dialogue by hand or import it.');
    const admin = await this.access.isAdmin(user);
    if (!admin) {
      const { used, limit } = await this.profile.dailyStatus(user, 'courseAi');
      if (used >= limit) {
        throw new HttpException({ statusCode: 429, error: 'Daily limit reached', message: 'You’ve used your ' + limit + ' AI generations for today. Try again tomorrow, or write the dialogue by hand.' }, HttpStatus.TOO_MANY_REQUESTS);
      }
      await this.profile.assertTokens(user);
    }
    // const d: Dialogue | null = await aiDialogue(words.map((w) => w.word), key, this.config.get<string>('OPENAI_MODEL', 'gpt-4o-mini'));
    const list = words.map((w) => w.word);
    const model = this.config.get<string>('ANTHROPIC_MODEL', 'claude-haiku-4-5');
    let d: Dialogue | null = await aiDialogue(list, key, model);
    let problem = d ? dayWordProblem(d, list, day) : '';
    if (d && problem) {
      d = await aiDialogue(list, key, model, problem);
      problem = d ? dayWordProblem(d, list, day) : '';
    }
    if (!d) throw new UnprocessableEntityException('AI couldn’t write a dialogue right now. Try again later, or write it by hand / import it.');
    if (problem) throw new UnprocessableEntityException('AI’s dialogue didn’t use day ' + day + '’s words (' + problem + '). Try again, or write / import it.');
    if (!admin) await this.profile.useDaily(user, 'courseAi', { checkTokens: false });
    await this.bank.create({ courseId: id, day, kind: 'dialogue', word: '', tense: '', prompt: d.title, explain: d.scenario, choices: [], answer: '', accept: [], data: d as unknown as Record<string, unknown>, source: 'ai', status: 'pending' });
    return { skipped: false, quota: await this.profile.dailyStatus(user, 'courseAi'), items: await this.list(user, id, day) };
  }

  /** The words a day's recap should use: the last words of the earlier days (empty on day 1). */
  reviewWords(c: CourseDocument, day: number): string[] {
    return c.toObject().days.filter((d) => d.day < day).flatMap((d) => d.words.map((w) => w.word)).slice(-RECAP_WORDS);
  }

  /** AI writes only the day's recap story (pending; replaces the day's pending recap). Admins aren't capped per day. */
  async generateRecap(user: string, id: string, day: number) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const review = this.reviewWords(c, day);
    if (!review.length) throw new BadRequestException('Day ' + day + ' has no earlier words to recap.');
    const key = this.config.get<string>('ANTHROPIC_API_KEY');
    if (!key) throw new UnprocessableEntityException('AI isn’t set up on the server. Write the recap by hand.');
    const admin = await this.access.isAdmin(user);
    if (!admin) {
      const { used, limit } = await this.profile.dailyStatus(user, 'courseAi');
      if (used >= limit) throw new HttpException({ statusCode: 429, error: 'Daily limit reached', message: 'You’ve used your ' + limit + ' AI generations for today. Try again tomorrow, or write the recap by hand.' }, HttpStatus.TOO_MANY_REQUESTS);
      await this.profile.assertTokens(user);
    }
    const r = await aiRecap(review, key, this.config.get<string>('ANTHROPIC_MODEL', 'claude-haiku-4-5'));
    if (!r) throw new UnprocessableEntityException('AI couldn’t write a recap right now. Try again later, or write it by hand.');
    if (!admin) await this.profile.useDaily(user, 'courseAi', { checkTokens: false });
    await this.bank.deleteMany({ courseId: id, day, kind: 'recap', status: 'pending' });
    await this.bank.create({ courseId: id, day, kind: 'recap', word: '', tense: '', prompt: r.text, explain: r.vi, choices: [], answer: '', accept: [], source: 'ai', status: 'pending' });
    return { review, items: await this.list(user, id, day) };
  }

  /** A question (or recap) the owner writes; approved straight away. */
  async create(user: string, id: string, day: number, dto: BankItemDto) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const choices = CHOICE_KINDS.includes(dto.kind) ? (dto.choices ?? []).map((x) => x.trim()) : [];
    const dialogue = dto.kind === 'dialogue' ? cleanDialogue(dto.data) : null;
    if (dialogue) this.assertDayWords(c, day, dialogue);
    this.validate(dto.kind, dto.prompt ?? '', choices, dto.answer ?? '', dto.word ?? '');
    if (dto.kind === 'recap') await this.bank.deleteMany({ courseId: id, day, kind: 'recap' });
    // One approved dialogue per day: the new one replaces it.
    if (dialogue) await this.bank.updateMany({ courseId: id, day, kind: 'dialogue', status: 'approved' }, { $set: { status: 'rejected' } });
    const q = await this.bank.create({
      courseId: id, day, kind: dto.kind, word: dto.word?.trim() ?? '', tense: dto.tense ?? '',
      prompt: dialogue ? dialogue.title : (dto.prompt ?? '').trim(), choices,
      answer: dto.answer?.trim() ?? '', accept: dto.accept ?? [], explain: dialogue ? dialogue.scenario : dto.explain?.trim() ?? '',
      data: dialogue as unknown as Record<string, unknown> | null, source: 'manual', status: 'approved'
    });
    return this.view(q);
  }

  /** A dialogue's blanks must be exactly the day's words: none missing, none from elsewhere. */
  private assertDayWords(c: CourseDocument, day: number, d: Dialogue): void {
    const words = (c.days.find((x) => x.day === day)?.words ?? []).map((w) => w.word);
    const problem = dayWordProblem(d, words, day);
    if (problem) throw new BadRequestException('The blanks must be day ' + day + '’s words. ' + problem + '.');
  }

  async update(user: string, id: string, qid: string, dto: UpdateBankItemDto) {
    const c = await this.owned(user, id);
    const q = await this.bank.findOne({ _id: qid, courseId: id });
    if (!q) throw new NotFoundException('Question not found.');
    const before = { prompt: q.prompt, answer: q.answer, kind: q.kind, accept: [...q.accept], choices: [...q.choices], explain: q.explain, tense: q.tense };
    if (dto.prompt !== undefined) q.prompt = dto.prompt.trim();
    if (dto.answer !== undefined) q.answer = dto.answer.trim();
    if (dto.choices !== undefined) q.choices = dto.choices.map((x) => x.trim());
    if (dto.accept !== undefined) q.accept = dto.accept;
    if (dto.explain !== undefined) q.explain = dto.explain.trim();
    if (dto.tense !== undefined) q.tense = dto.tense;
    if (dto.word !== undefined) q.word = dto.word.trim();
    if (dto.status !== undefined) q.status = dto.status;
    // The owner looked at it again: no longer "meaning changed".
    q.stale = false;
    if (q.kind === 'dialogue' && dto.data !== undefined) {
      const d = cleanDialogue(dto.data);
      this.assertDayWords(c, q.day, d);
      q.data = d as unknown as Record<string, unknown>;
      q.prompt = d.title;
      q.explain = d.scenario;
      q.markModified('data');
    }
    this.validate(q.kind, q.prompt, q.choices, q.answer, q.word);
    // Only one recap and one dialogue per day are used.
    if ((q.kind === 'recap' || q.kind === 'dialogue') && q.status === 'approved') {
      await this.bank.updateMany({ courseId: id, day: q.day, kind: q.kind, status: 'approved', _id: { $ne: q._id } }, { $set: { status: 'rejected' } });
    }
    await q.save();
    // Homework already made with it gets the fix, and handed-in answers are marked again; reports on it are done.
    const changed = JSON.stringify([before.prompt, before.answer, before.accept, before.choices, before.explain, before.tense]) !== JSON.stringify([q.prompt, q.answer, q.accept, q.choices, q.explain, q.tense]);
    const synced = changed && QUESTION_KINDS.includes(q.kind) ? await this.reports.syncBankItem(q, before) : { homework: 0, regraded: 0 };
    if (changed || q.status === 'rejected') await this.reports.resolveBank(String(q._id));
    return { ...this.view(q), synced };
  }

  /**
   * Imports tense questions (from the owner's CSV/JSON) for a day that has words. Each row is checked on its own;
   * good rows are saved (approved), bad ones are reported by their index with the reason.
   */
  async importItems(user: string, id: string, day: number, rows: Record<string, unknown>[]) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const words = c.days.find((d) => d.day === day)?.words ?? [];
    if (!words.length) throw new BadRequestException('Add words to day ' + day + ' before importing questions.');
    const byLower = new Map(words.map((w) => [w.word.toLowerCase(), w.word]));
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
    const list = (v: unknown) => (Array.isArray(v) ? v.map(text).filter(Boolean) : text(v) ? text(v).split('|').map((x) => x.trim()).filter(Boolean) : []);
    const docs: Partial<BankItem>[] = [];
    const errors: { index: number; message: string }[] = [];
    rows.forEach((r, index) => {
      try {
        const rawKind = text(r.kind ?? r.type).toLowerCase();
        const kind = ['tense', 'typed', 'type'].includes(rawKind) ? 'tense' : ['tensechoice', 'multi', 'choice', 'mc', 'multiple'].includes(rawKind) ? 'tenseChoice'
          : ['word', 'word-typed', 'wordfill', 'word-fill'].includes(rawKind) ? 'wordFill' : ['word-multi', 'wordmulti', 'word-choice', 'wordfillchoice'].includes(rawKind) ? 'wordFillChoice' : '';
        if (!kind) throw new BadRequestException('Type must be "typed" or "multi" (verb tense), or "word" or "word-multi" (the word itself).');
        const word = byLower.get(text(r.word).toLowerCase());
        if (!word) throw new BadRequestException('“' + text(r.word) + '” isn’t one of day ' + day + '’s words.');
        const tense = text(r.tense);
        if (tense && !(TENSES as readonly string[]).includes(tense)) throw new BadRequestException('Unknown tense “' + tense + '”. Use one of: ' + TENSES.join(', ') + '.');
        const prompt = text(r.prompt ?? r.sentence);
        const answer = text(r.answer);
        const choices = CHOICE_KINDS.includes(kind) ? (Array.isArray(r.choices) ? list(r.choices) : [r.choice1, r.choice2, r.choice3, r.choice4].map(text).filter(Boolean)) : [];
        if (CHOICE_KINDS.includes(kind) && choices.length === 3 && answer && !choices.includes(answer)) choices.push(answer);
        this.validate(kind, prompt, choices, answer, word);
        if (prompt.length > 1500 || answer.length > 80 || choices.some((x) => x.length > 80)) throw new BadRequestException('Text is too long.');
        docs.push({ courseId: id, day, kind, word, tense: WORD_KINDS.includes(kind) ? '' : tense, prompt, choices, answer, accept: list(r.accept).slice(0, 5), explain: text(r.explain).slice(0, 1500), source: 'manual', status: 'approved' });
      } catch (e) {
        errors.push({ index, message: e instanceof Error ? e.message : 'Invalid row.' });
      }
    });
    if (docs.length) await this.bank.insertMany(docs);
    return { added: docs.length, errors, items: await this.list(user, id, day) };
  }

  /** Approve or reject several items at once. */
  async setStatus(user: string, id: string, ids: string[], status: BankStatus) {
    await this.owned(user, id);
    await this.bank.updateMany({ courseId: id, _id: { $in: ids }, kind: { $nin: ['recap', 'dialogue'] } }, { $set: { status, ...(status === 'approved' ? { stale: false } : {}) } });
    // Recaps and dialogues one at a time, so a day keeps a single approved one of each.
    const recaps = await this.bank.find({ courseId: id, _id: { $in: ids }, kind: { $in: ['recap', 'dialogue'] } });
    for (const r of recaps) await this.update(user, id, String(r._id), { status });
    if (status === 'rejected') for (const qid of ids) await this.reports.resolveBank(qid);
    return { updated: ids.length };
  }

  async remove(user: string, id: string, qid: string): Promise<void> {
    await this.owned(user, id);
    await this.bank.deleteOne({ _id: qid, courseId: id });
  }

  /**
   * These words' meaning changed in this course (the library word, or the course's own change): their questions go
   * back to pending, marked "meaning changed", so homework doesn't use a sentence written for the old meaning.
   */
  async flagWords(courseId: string, words: string[]): Promise<number> {
    if (!words.length) return 0;
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const r = await this.bank.updateMany(
      { courseId, word: { $in: words.map((w) => new RegExp('^' + esc(w) + '$', 'i')) }, status: { $ne: 'rejected' } },
      { $set: { stale: true, status: 'pending' } }
    );
    return r.modifiedCount;
  }

  /** Bank item ids by their sentence, for a course (homework questions made before they kept their bank item). */
  async idsByPrompt(courseId: string, prompts: string[]): Promise<[string, string][]> {
    const list = await this.bank.find({ courseId, prompt: { $in: prompts } }, { prompt: 1 }).lean();
    return list.map((b) => [b.prompt, String(b._id)]);
  }

  /** Approved items for some days of a course (for homework and warm-ups). */
  async approved(courseId: string, days: number[]): Promise<BankItemDocument[]> {
    return this.bank.find({ courseId, day: { $in: days }, status: 'approved' }).sort({ _id: 1 });
  }

  async removeCourses(courseIds: string[]): Promise<void> {
    await this.bank.deleteMany({ courseId: { $in: courseIds } });
  }

  /* ---------- the word sentence bank ---------- */

  /**
   * The bank's sentences for a day's words, for the owner to pick from: each with whether it's already in this
   * course and whether it can become a tense question (typed / multiple choice). `has`: tenses the word already has here.
   */
  async bankSentences(user: string, id: string, day: number) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const words = (c.days.find((d) => d.day === day)?.words ?? []).map((w) => w.word);
    const [byWord, mine] = await Promise.all([
      this.sentenceBank.forWords(words),
      this.bank.find({ courseId: id, kind: { $in: TENSE_KINDS }, status: { $ne: 'rejected' } }, { word: 1, tense: 1, prompt: 1, answer: 1, sourceId: 1 }).lean()
    ]);
    const used = new Set(mine.flatMap((b) => [b.sourceId, sentenceKey(fullSentence({ type: 'tense', prompt: b.prompt, answer: b.answer }))]).filter(Boolean));
    return {
      words: words.map((word) => ({
        word,
        has: [...new Set(mine.filter((b) => b.word.toLowerCase() === word.toLowerCase()).map((b) => b.tense))],
        sentences: (byWord.get(word.toLowerCase()) ?? []).map((s) => {
          const q = questionFrom(s);
          return {
            id: String(s._id), sentence: s.sentence, verb: s.verb, tense: s.tense, tenseLabel: TENSE_LABEL[s.tense as Tense] ?? '', context: s.context, level: s.level,
            used: used.has(String(s._id)) || used.has(s.key), canAsk: !!q, canChoose: !!q?.canChoose
          };
        })
      }))
    };
  }

  /**
   * Approved tense questions of OTHER courses for these words, not already in this course (same source, or same sentence).
   * With tenses / perWord: at most perWord per word, the chosen tenses first, one per tense where possible.
   */
  private async reusable(id: string, day: number, words: string[], tenses?: readonly string[], perWord?: number) {
    const lower = words.map((w) => w.toLowerCase());
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const [found, mine] = await Promise.all([
      this.bank.find({ courseId: { $ne: id }, kind: { $in: QUESTION_KINDS }, status: 'approved', word: { $in: lower.map((w) => new RegExp('^' + esc(w) + '$', 'i')) } }).sort({ createdAt: -1 }).limit(2000).lean(),
      this.bank.find({ courseId: id, kind: { $in: QUESTION_KINDS }, status: { $ne: 'rejected' } }, { prompt: 1, answer: 1, sourceId: 1 }).lean()
    ]);
    const keyOf = (b: { prompt: string; answer: string }) => sentenceKey(fullSentence({ type: 'tense', prompt: b.prompt, answer: b.answer }));
    const taken = new Set(mine.flatMap((b) => [b.sourceId, keyOf(b)]).filter(Boolean));
    const out: typeof found = [];
    for (const w of lower) {
      const seen = new Set<string>();
      let list = found.filter((b) => b.word.toLowerCase() === w).filter((b) => {
        const k = keyOf(b);
        if (taken.has(String(b._id)) || taken.has(k) || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      if (tenses?.length) list = [...list.filter((b) => tenses.includes(b.tense)), ...list.filter((b) => !tenses.includes(b.tense))];
      if (perWord) {
        // One per tense first, so a word gets variety.
        const byTense = new Map<string, typeof list>();
        for (const b of list) byTense.set(b.tense, [...(byTense.get(b.tense) ?? []), b]);
        const spread: typeof list = [];
        while (spread.length < perWord && [...byTense.values()].some((x) => x.length)) for (const x of byTense.values()) { const b = x.shift(); if (b && spread.length < perWord) spread.push(b); }
        list = spread;
      }
      out.push(...list);
    }
    void day;
    return out;
  }

  /** Copies other courses' questions into a day (the word spelled as in this day). */
  private async copyQuestions(id: string, day: number, items: BankItemDocument[] | (BankItem & { _id: unknown })[], status: 'approved' | 'pending') {
    if (!items.length) return 0;
    const c = await this.courses.findById(id, { days: 1 }).lean();
    const words = new Map((c?.days.find((d) => d.day === day)?.words ?? []).map((w) => [w.word.toLowerCase(), w.word]));
    const docs: Partial<BankItem>[] = items.flatMap((b) => {
      const word = words.get(b.word.toLowerCase());
      return word ? [{ courseId: id, day, kind: b.kind, word, tense: b.tense, prompt: b.prompt, choices: b.choices, answer: b.answer, accept: b.accept, explain: b.explain, source: 'course', sourceId: String(b._id), status }] : [];
    });
    if (docs.length) await this.bank.insertMany(docs);
    return docs.length;
  }

  /** Other courses' approved questions for the day's words, to pick from (copies are approved: they were approved there). */
  async reuseList(user: string, id: string, day: number) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const words = (c.days.find((d) => d.day === day)?.words ?? []).map((w) => w.word);
    const found = await this.reusable(id, day, words);
    const titles = new Map((await this.courses.find({ _id: { $in: [...new Set(found.map((b) => b.courseId))] } }, { title: 1 }).lean()).map((x) => [String(x._id), x.title]));
    return {
      words: words.map((word) => ({
        word,
        items: found.filter((b) => b.word.toLowerCase() === word.toLowerCase()).slice(0, 30).map((b) => ({
          id: String(b._id), kind: b.kind, tense: b.tense, tenseLabel: TENSE_LABEL[b.tense as Tense] ?? '', prompt: b.prompt, answer: b.answer,
          choices: b.choices, explain: b.explain, course: titles.get(b.courseId) ?? ''
        }))
      }))
    };
  }

  async reuseAdd(user: string, id: string, day: number, ids: string[]) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const words = (c.days.find((d) => d.day === day)?.words ?? []).map((w) => w.word);
    const allowed = new Set((await this.reusable(id, day, words)).map((b) => String(b._id)));
    const picked = await this.bank.find({ _id: { $in: ids.filter((x) => allowed.has(x)) } }).lean();
    const added = await this.copyQuestions(id, day, picked, 'approved');
    return { added, skipped: ids.length - added, items: await this.list(user, id, day) };
  }

  /** Copies picked bank sentences into the day's questions (approved: the bank is checked already). */
  async addFromBank(user: string, id: string, day: number, items: { id: string; kind: 'tense' | 'tenseChoice' }[]) {
    const c = await this.owned(user, id);
    this.checkDay(c, day);
    const words = new Map((c.days.find((d) => d.day === day)?.words ?? []).map((w) => [w.word.toLowerCase(), w.word]));
    const found = new Map((await this.sentenceBank.findByIds(items.map((x) => x.id))).map((s) => [String(s._id), s]));
    const taken = new Set((await this.bank.find({ courseId: id, sourceId: { $in: [...found.keys()] }, status: { $ne: 'rejected' } }, { sourceId: 1 }).lean()).map((b) => b.sourceId));
    const explains = await this.grammar.explains([...found.values()].map((s) => s.sentence));
    const docs: Partial<BankItem>[] = [];
    const skipped: string[] = [];
    for (const it of items) {
      const s = found.get(it.id);
      const word = s ? words.get(s.word.toLowerCase()) : undefined;
      const g = s ? explains.get(sentenceKey(s.sentence)) : undefined;
      const q = s ? questionFrom(s, g?.subject) : null;
      if (!s || !word || !q || taken.has(it.id)) { skipped.push(it.id); continue; }
      taken.add(it.id);
      const choice = it.kind === 'tenseChoice' && q.canChoose;
      docs.push({
        courseId: id, day, kind: choice ? 'tenseChoice' : 'tense', word, tense: s.tense,
        // Multiple choice shows the verb forms, so the sentence doesn't need the verb in brackets.
        prompt: choice ? q.prompt.replace(/\s*\([^)]*\)/, '') : q.prompt,
        choices: choice ? shuffle([q.answer, ...shuffle(q.choices).slice(0, 3)]) : [],
        answer: q.answer, accept: q.accept, explain: g?.explain ?? '', source: 'bank', sourceId: it.id, status: 'approved'
      });
    }
    if (docs.length) await this.bank.insertMany(docs);
    return { added: docs.length, skipped: skipped.length, items: await this.list(user, id, day) };
  }
}
