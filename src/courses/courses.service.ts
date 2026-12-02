import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomInt } from 'crypto';
import { Model } from 'mongoose';
import { todayKey } from '../common/day';
import { cleanFamily } from '../common/family';
import { AccessService } from '../access/access';

/** A real calendar date in YYYY-MM-DD form. */
function validDate(s: string): boolean {
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
import type { Topic } from '../library/library.schema';
import { LibraryService } from '../library/library.service';
import { LookupService } from '../lookup/lookup';
import { ProfileService } from '../profile/profile.service';
import { Tag, normalizeTag } from '../tags/tags';
import { User } from '../users/user.schema';
import { WordsService } from '../words/words.service';
import { Course, CourseDocument, CourseWord, CourseWordRef, Enrollment, EnrollmentDocument, TOTAL_DAYS, currentDay } from './course.schema';
import { CourseWordsService, senseOf } from './course-words';
import { CourseWordDto, CreateCourseDto, UpdateCourseDto } from './courses.dto';
import { HomeworkService } from './homework.service';
import { NotificationsService } from '../notifications/notifications.service';
import { QuestionsService } from './questions.service';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I, easy to read out

@Injectable()
export class CoursesService {
  constructor(
    @InjectModel(Course.name) private readonly courses: Model<Course>,
    @InjectModel(Enrollment.name) private readonly enrollments: Model<Enrollment>,
    @InjectModel(Tag.name) private readonly tags: Model<Tag>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly words: WordsService,
    private readonly library: LibraryService,
    private readonly lookup: LookupService,
    private readonly profile: ProfileService,
    private readonly homework: HomeworkService,
    private readonly questions: QuestionsService,
    private readonly notes: NotificationsService,
    private readonly access: AccessService,
    private readonly courseWords: CourseWordsService
  ) {}

  /* ---------- views ---------- */

  private async memberCounts(ids: string[]): Promise<Record<string, number>> {
    if (!ids.length) return {};
    const rows = await this.enrollments.aggregate<{ _id: string; n: number }>([{ $match: { courseId: { $in: ids } } }, { $group: { _id: '$courseId', n: { $sum: 1 } } }]);
    return Object.fromEntries(rows.map((r) => [r._id, r.n]));
  }

  private enrollmentView(e: EnrollmentDocument | null, c: CourseDocument, scores: number[] = []) {
    if (!e) return null;
    return {
      // Every day learned: the course is done (the app shows it as completed).
      completed: new Set(e.learned.map((l) => l.day)).size >= c.totalDays,
      // My handed-in homework: how many days, and the average score.
      homework: scores.length, avgScore: scores.length ? Math.round(scores.reduce((s, x) => s + x, 0) / scores.length) : null,
      startDay: e.startDay, currentDay: currentDay(e, c.totalDays),
      learned: e.learned.map((l) => l.day).sort((a, b) => a - b),
      warmedUp: (e.warmedUp ?? []).map((w) => w.day).sort((a, b) => a - b),
      listened: (e.listened ?? []).map((w) => w.day).sort((a, b) => a - b)
    };
  }

  /** Card data for course lists. */
  /** isOwner: the viewer can manage the course (admins manage every course). */
  private summary(c: CourseDocument, user: string, members: number, e: EnrollmentDocument | null, admin = false, scores: number[] = []) {
    const isOwner = admin;
    return {
      id: String(c._id), title: c.title, description: c.description, ownerId: c.ownerId, ownerName: c.ownerName, isOwner,
      visibility: c.visibility, wordsPerDay: c.wordsPerDay, dictationPerDay: c.dictationPerDay ?? 2, totalDays: c.totalDays, tag: c.tag, startDate: c.startDate ?? '',
      readyDays: c.days.filter((d) => d.words.length > 0).length, members,
      ...(isOwner ? { joinCode: c.joinCode } : {}),
      enrollment: this.enrollmentView(e, c, scores)
    };
  }

  /**
   * Full course. The owner sees every day's words; a learner sees the words of the days that are open
   * for them (future days show only how many words they have).
   */
  private detail(
    c: CourseDocument, full: { day: number; words: CourseWord[] }[], user: string, members: number, e: EnrollmentDocument | null,
    scores = new Map<number, number>(), bank?: Map<number, { pending: number; approved: number }>, admin = false
  ) {
    const base = this.summary(c, user, members, e, admin, [...scores.values()]);
    const open = base.isOwner ? c.totalDays : e ? currentDay(e, c.totalDays) : 0;
    const byDay = new Map(full.map((d) => [d.day, d.words]));
    const days = Array.from({ length: c.totalDays }, (_, i) => {
      const n = i + 1;
      const words = byDay.get(n) ?? [];
      return {
        day: n, count: words.length, words: n <= open ? words : null, myScore: scores.get(n) ?? null,
        // Owner only: tense questions / recap waiting for approval and approved.
        ...(bank ? { bank: bank.get(n) ?? { pending: 0, approved: 0 } } : {})
      };
    });
    return { ...base, days };
  }

  /* ---------- access ---------- */

  private async load(id: string): Promise<CourseDocument> {
    const c = await this.courses.findById(id);
    if (!c) throw new NotFoundException('Course not found.');
    return c;
  }

  private async loadOwned(user: string, id: string): Promise<CourseDocument> {
    const c = await this.load(id);
    await this.access.requireAdmin(user, 'Only an admin can change courses.');
    return c;
  }

  /* ---------- lists ---------- */

  async list(user: string, scope = 'joined') {
    let list: CourseDocument[];
    const mine = await this.enrollments.find({ user });
    const myEnrollment = new Map(mine.map((e) => [e.courseId, e]));
    if (scope === 'mine') list = await this.courses.find({ ownerId: user }).sort({ createdAt: -1 });
    else if (scope === 'public') list = await this.courses.find({ visibility: 'public' }).sort({ createdAt: -1 }).limit(100);
    else list = await this.courses.find({ _id: { $in: mine.map((e) => e.courseId) } }).sort({ updatedAt: -1 });
    const counts = await this.memberCounts(list.map((c) => String(c._id)));
    const admin = await this.access.isAdmin(user);
    const scores = await this.homework.myScoresByCourse(user, [...myEnrollment.keys()]);
    return list.map((c) => this.summary(c, user, counts[String(c._id)] ?? 0, myEnrollment.get(String(c._id)) ?? null, admin, scores.get(String(c._id))));
  }

  async get(user: string, id: string) {
    const c = await this.load(id);
    const e = await this.enrollments.findOne({ user, courseId: id });
    const admin = await this.access.isAdmin(user);
    // Private courses are only visible to admins and learners who joined with the code.
    if (c.visibility !== 'public' && !admin && !e) throw new NotFoundException('Course not found.');
    const counts = await this.memberCounts([id]);
    // The words with their library details (only the open days' are sent).
    const open = admin ? c.totalDays : e ? currentDay(e, c.totalDays) : 0;
    const full = await this.courseWords.days({ days: c.days.filter((d) => d.day <= open) });
    return this.detail(c, full, user, counts[id] ?? 0, e, e ? await this.homework.myScores(user, id) : undefined, admin ? await this.questions.counts(id) : undefined, admin);
  }

  /* ---------- owner: create & edit ---------- */

  private async newCode(): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const code = Array.from({ length: 6 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
      if (!(await this.courses.exists({ joinCode: code }))) return code;
    }
    throw new ConflictException('Could not create a join code, please try again.');
  }

  async create(user: string, dto: CreateCourseDto) {
    await this.access.requireAdmin(user, 'Only an admin can create courses.');
    const u = await this.users.findById(user);
    const slug = normalizeTag(dto.title).replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    const c = await this.courses.create({
      ownerId: user, ownerName: u?.name ?? '', title: dto.title, description: dto.description?.trim() ?? '',
      wordsPerDay: dto.wordsPerDay ?? 5, dictationPerDay: dto.dictationPerDay ?? 2, totalDays: TOTAL_DAYS, visibility: dto.visibility ?? 'private', startDate: this.checkDate(dto.startDate),
      joinCode: await this.newCode(), tag: 'course-' + (slug || 'words'), days: []
    });
    return this.detail(c, [], user, 0, null, undefined, undefined, true);
  }

  private checkDate(s?: string): string {
    if (!s) return '';
    if (!validDate(s)) throw new BadRequestException('Start date ' + s + ' isn’t a real date.');
    return s;
  }

  /** Moves every learner to the course's start date, or back to the day they joined when it's cleared. */
  private async applyStartDate(c: CourseDocument) {
    const courseId = String(c._id);
    if (c.startDate) {
      await this.enrollments.updateMany({ courseId }, { $set: { startDay: c.startDate } });
      return;
    }
    const all = await this.enrollments.find({ courseId }, { createdAt: 1 }).lean<{ _id: unknown; createdAt?: Date }[]>();
    for (const e of all) await this.enrollments.updateOne({ _id: e._id }, { $set: { startDay: todayKey(e.createdAt ?? new Date()) } });
  }

  async update(user: string, id: string, dto: UpdateCourseDto) {
    const c = await this.loadOwned(user, id);
    const newStart = dto.startDate !== undefined ? this.checkDate(dto.startDate) : undefined;
    const startChanged = newStart !== undefined && newStart !== (c.startDate ?? '');
    if (startChanged) c.startDate = newStart;
    if (dto.title !== undefined) c.title = dto.title;
    if (dto.description !== undefined) c.description = dto.description.trim();
    if (dto.visibility !== undefined) c.visibility = dto.visibility;
    if (dto.dictationPerDay !== undefined) c.dictationPerDay = dto.dictationPerDay;
    if (dto.wordsPerDay !== undefined) {
      const most = Math.max(0, ...c.days.map((d) => d.words.length));
      if (dto.wordsPerDay < most) throw new BadRequestException('Some days already have ' + most + ' words. Remove words first, or choose at least ' + most + '.');
      c.wordsPerDay = dto.wordsPerDay;
    }
    await c.save();
    if (startChanged) await this.applyStartDate(c);
    return this.get(user, id);
  }

  async remove(user: string, id: string): Promise<void> {
    await this.loadOwned(user, id);
    await Promise.all([this.courses.deleteOne({ _id: id }), this.enrollments.deleteMany({ courseId: id }), this.homework.removeCourse(id), this.questions.removeCourses([id])]);
  }

  /** Replaces the words of one day. */
  async setDay(user: string, id: string, day: number, words: CourseWordDto[]) {
    const c = await this.loadOwned(user, id);
    if (!Number.isInteger(day) || day < 1 || day > c.totalDays) throw new BadRequestException('Day must be between 1 and ' + c.totalDays + '.');
    if (words.length > c.wordsPerDay) throw new BadRequestException('This course has ' + c.wordsPerDay + ' words per day.');
    const seen = new Set<string>();
    for (const w of words) {
      const key = w.word.trim().toLowerCase();
      if (seen.has(key)) throw new BadRequestException('“' + w.word + '” is in this day twice.');
      seen.add(key);
    }
    // Stored as links to the library words with only what the editor changed (a word not in the library keeps every detail).
    const clean = await this.courseWords.refs(words.map((w) => ({
      word: w.word.trim(), ipa: w.ipa ?? '', pos: w.pos ?? 'Noun', meaning: w.meaning ?? '', vi: w.vi ?? '', ex: w.ex ?? '',
      syn: w.syn ?? [], ant: w.ant ?? [], level: w.level ?? 'B1', libraryId: w.libraryId ?? '', source: w.source ?? 'manual',
      family: cleanFamily(w.family)
    })));
    // A word kept on the day whose meaning changed: its questions are checked again.
    const before = new Map((await this.courseWords.day(c, day)).map((w) => [w.word.toLowerCase(), senseOf(w)]));
    const after = await this.courseWords.day({ days: [{ day, words: clean }] }, day);
    const changed = after.filter((w) => before.has(w.word.toLowerCase()) && before.get(w.word.toLowerCase()) !== senseOf(w)).map((w) => w.word);
    const others = c.days.filter((d) => d.day !== day);
    c.days = (clean.length ? [...others, { day, words: clean }] : others).sort((a, b) => a.day - b.day);
    await c.save();
    await this.questions.flagWords(id, changed);
    return this.get(user, id);
  }

  /**
   * Fills the days with built-in library words: `empty` tops up each day to wordsPerDay and keeps what is there;
   * `replace` (only before anyone has joined) chooses every day again. Easier words go to the earlier days.
   */
  async autoFill(user: string, id: string, levels: string[], topics: string[], mode: 'empty' | 'replace', skipMine = false) {
    const c = await this.loadOwned(user, id);
    if (mode === 'replace' && (await this.enrollments.exists({ courseId: id }))) {
      throw new ConflictException('People have joined this course, so its words can’t all be replaced. Fill the empty places instead.');
    }
    const kept = mode === 'replace' ? [] : c.toObject().days;
    const byDay = new Map<number, CourseWordRef[]>(kept.map((d) => [d.day, [...d.words]]));
    let need = 0;
    for (let day = 1; day <= c.totalDays; day++) need += Math.max(0, c.wordsPerDay - (byDay.get(day)?.length ?? 0));
    if (!need) throw new BadRequestException('Every day already has ' + c.wordsPerDay + ' words.');
    const exclude = new Set(kept.flatMap((d) => d.words.map((w) => w.word.toLowerCase())));
    // Words I already have in My Vocabulary: not picked again.
    if (skipMine) for (const w of await this.words.brief(user)) exclude.add(w.wordLower ?? w.word.toLowerCase());
    const picked = await this.library.pickForCourse(need, levels, topics, exclude);
    if (!picked.length) throw new BadRequestException('No library words match these levels and topics.');
    const rank = (l: string) => ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].indexOf(l);
    picked.sort((a, b) => rank(a.level) - rank(b.level));
    let next = 0;
    for (let day = 1; day <= c.totalDays && next < picked.length; day++) {
      const words = byDay.get(day) ?? [];
      while (words.length < c.wordsPerDay && next < picked.length) {
        const w = picked[next++];
        // A link to the library word, nothing changed.
        words.push({ word: w.word, libraryId: String(w._id), source: 'library', overrides: {} });
      }
      byDay.set(day, words);
    }
    c.days = [...byDay].filter(([, w]) => w.length).map(([day, words]) => ({ day, words })).sort((a, b) => a.day - b.day);
    await c.save();
    return { added: picked.length, missing: need - picked.length, course: await this.get(user, id) };
  }

  /**
   * Details for a word to put in a course: the library's entry when there is one (free);
   * otherwise AI (or the free dictionaries), limited per user per day.
   */
  async aiWord(user: string, raw: string) {
    const word = raw.trim();
    const lib = await this.library.findByWord(word.toLowerCase());
    if (lib) {
      return {
        source: 'library' as const, quota: await this.profile.dailyStatus(user, 'courseAi'),
        word: { word: lib.word, ipa: lib.ipa, pos: lib.pos, meaning: lib.meaning, vi: lib.vi, ex: lib.ex, syn: lib.syn, ant: lib.ant, level: lib.level, libraryId: String(lib._id), source: 'library', family: lib.toObject().family ?? [] }
      };
    }
    if (!(await this.profile.useDaily(user, 'courseAi'))) {
      const { limit } = await this.profile.dailyStatus(user, 'courseAi');
      throw new HttpException({ statusCode: 429, error: 'Daily limit reached', message: limit ? 'You’ve generated ' + limit + ' words with AI today. Add the rest by hand, or try again tomorrow.' : 'AI word generation isn’t included in your plan. Add the words by hand.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const r = await this.lookup.external(word);
    const quota = await this.profile.dailyStatus(user, 'courseAi');
    if (!r) throw new NotFoundException({ statusCode: 404, error: 'Not Found', message: 'No details found for “' + word + '”.', quota });
    return {
      source: r.source === 'ai' ? ('ai' as const) : ('online' as const), quota,
      word: { word, ipa: r.ipa ?? '', pos: r.pos ?? 'Noun', meaning: r.meaning ?? '', vi: r.vi ?? '', ex: r.ex ?? '', syn: r.syn ?? [], ant: r.ant ?? [], level: r.level ?? 'B1', libraryId: '', source: 'ai', family: r.family ?? [] }
    };
  }

  /** Adds one of the course's own words to the shared library (the owner chooses to). */
  async shareWord(user: string, id: string, day: number, index: number, topic: Topic = 'other') {
    const c = await this.loadOwned(user, id);
    const d = c.days.find((x) => x.day === day);
    const w = d?.words[index];
    if (!d || !w) throw new NotFoundException('Word not found in this day.');
    if (!w.libraryId) {
      const full = (await this.courseWords.day({ days: [{ day, words: [w] }] }, day))[0];
      const existing = await this.library.findByWord(w.word.toLowerCase());
      if (!existing) await this.library.shareData(user, full, topic);
      // Now a link to the library word, keeping only what differs from it.
      d.words[index] = (await this.courseWords.refs([{ ...full, libraryId: '' }]))[0];
      c.markModified('days');
      await c.save();
    }
    return this.get(user, id);
  }

  /* ---------- learners ---------- */

  async join(user: string, id: string, code?: string) {
    const c = await this.load(id);
    const ok = c.visibility === 'public' || c.ownerId === user || (!!code && code.toUpperCase() === c.joinCode) || (await this.access.isAdmin(user));
    if (!ok) throw new NotFoundException('Course not found.');
    const r = await this.enrollments.updateOne({ user, courseId: id }, { $setOnInsert: { user, courseId: id, startDay: c.startDate || todayKey(), learned: [], warmedUp: [], listened: [] } }, { upsert: true });
    if (r.upsertedCount) {
      const u = await this.users.findById(user, { name: 1 }).lean();
      await this.notes.memberJoined(c.ownerId, user, id, c.title, u?.name || 'Someone').catch(() => undefined);
    }
    return this.get(user, id);
  }

  async joinByCode(user: string, code: string) {
    const c = await this.courses.findOne({ joinCode: code });
    if (!c) throw new NotFoundException('No course has the code ' + code + '.');
    return this.join(user, String(c._id), code);
  }

  async leave(user: string, id: string): Promise<void> {
    await Promise.all([this.enrollments.deleteOne({ user, courseId: id }), this.homework.removeLearner(user, id)]);
  }

  /**
   * Learns an open day: its words go into My Vocabulary (tagged with the course tag);
   * words already there are kept as they are.
   */
  /** The course, my enrollment and an open day's words. */
  private async openDay(user: string, id: string, day: number) {
    const c = await this.load(id);
    const e = await this.enrollments.findOne({ user, courseId: id });
    if (!e) throw new ForbiddenException('Join the course first.');
    if (day < 1 || day > currentDay(e, c.totalDays)) throw new ForbiddenException('Day ' + day + ' isn’t open yet.');
    const words = await this.courseWords.day(c, day);
    if (!words.length) throw new BadRequestException('Day ' + day + ' has no words yet.');
    return { c, e, words };
  }

  /** Saves some of a day's words to My Vocabulary (tagged with the course tag); words already there are kept as they are. */
  private async saveDayWords(user: string, c: CourseDocument, words: CourseWord[], only?: string[]) {
    const pick = only ? new Set(only.map((w) => w.trim().toLowerCase())) : null;
    const chosen = pick ? words.filter((w) => pick.has(w.word.toLowerCase())) : words;
    if (chosen.length) await this.tags.updateOne({ user, name: c.tag }, { $setOnInsert: { user, name: c.tag } }, { upsert: true });
    const added = [];
    const skipped: string[] = [];
    for (const w of chosen) {
      if (await this.words.findByWord(user, w.word)) { skipped.push(w.word); continue; }
      const created = await this.words.create(user, { word: w.word, ipa: w.ipa, pos: w.pos, meaning: w.meaning, vi: w.vi, ex: w.ex, syn: w.syn, ant: w.ant, level: w.level, tags: [c.tag], family: w.family ?? [] });
      added.push(created);
    }
    return { added, skipped };
  }

  /**
   * Marks an open day as learned. `save` lists the words to also put in My Vocabulary
   * ([] = none); when it's left out every word is saved (what older app versions expect).
   */
  async learn(user: string, id: string, day: number, save?: string[]) {
    const { c, e, words } = await this.openDay(user, id, day);
    const { added, skipped } = await this.saveDayWords(user, c, words, save);
    if (!e.learned.some((l) => l.day === day)) {
      e.learned.push({ day, at: new Date() });
      await e.save();
    }
    return { added, skipped, tag: c.tag, course: await this.get(user, id) };
  }

  /** Saves chosen words of an open day to My Vocabulary, without marking the day learned. */
  async saveWords(user: string, id: string, day: number, words: string[]) {
    const { c, words: dayWords } = await this.openDay(user, id, day);
    const unknown = words.filter((w) => !dayWords.some((d) => d.word.toLowerCase() === w.trim().toLowerCase()));
    if (unknown.length) throw new BadRequestException('Not in day ' + day + ': ' + unknown.join(', '));
    return { ...(await this.saveDayWords(user, c, dayWords, words)), tag: c.tag };
  }

  /** Account deletion: the user's courses (with everyone's enrollments and homework in them) and the user's own enrollments and homework. */
  async deleteForUser(user: string): Promise<void> {
    const owned = (await this.courses.find({ ownerId: user }, { _id: 1 }).lean()).map((c) => String(c._id));
    await Promise.all([
      this.courses.deleteMany({ ownerId: user }),
      this.enrollments.deleteMany({ $or: [{ user }, { courseId: { $in: owned } }] }),
      this.homework.deleteForUser(user, owned),
      this.questions.removeCourses(owned)
    ]);
  }
}
