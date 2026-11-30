import { Module } from '@nestjs/common';
import { SentenceAttempt, SentenceAttemptSchema } from '../practice/sentence-grade';
import { MongooseModule } from '@nestjs/mongoose';
import { LibraryModule } from '../library/library.module';
import { LookupModule } from '../lookup/lookup';
import { ProfileModule } from '../profile/profile.module';
import { TagsModule } from '../tags/tags';
import { User, UserSchema } from '../users/user.schema';
import { NotificationsModule } from '../notifications/notifications.module';
import { SentenceBankModule } from '../sentence-bank/sentence-bank';
import { WordsModule } from '../words/words.module';
import { LibraryWord, LibraryWordSchema } from '../library/library.schema';
import { Course, CourseSchema, Enrollment, EnrollmentSchema } from './course.schema';
import { CourseWordsService } from './course-words';
import { QuestionReport, QuestionReportSchema, QuestionReportsController, QuestionReportsService } from './question-reports';
import { CoursesController } from './courses.controller';
import { CoursesService } from './courses.service';
import { BankItem, BankItemSchema, Homework, HomeworkSchema, Submission, SubmissionSchema } from './homework.schema';
import { HomeworkService } from './homework.service';
import { QuestionsService } from './questions.service';
import { SentenceGrammar, SentenceGrammarSchema, SentenceGrammarService } from './sentence-grammar';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Course.name, schema: CourseSchema },
      { name: Enrollment.name, schema: EnrollmentSchema },
      { name: Homework.name, schema: HomeworkSchema },
      { name: Submission.name, schema: SubmissionSchema },
      { name: BankItem.name, schema: BankItemSchema },
      { name: User.name, schema: UserSchema },
      { name: SentenceGrammar.name, schema: SentenceGrammarSchema },
      { name: SentenceAttempt.name, schema: SentenceAttemptSchema },
      { name: LibraryWord.name, schema: LibraryWordSchema },
      { name: QuestionReport.name, schema: QuestionReportSchema }
    ]),
    WordsModule, LibraryModule, LookupModule, ProfileModule, TagsModule, NotificationsModule, SentenceBankModule
  ],
  controllers: [CoursesController, QuestionReportsController],
  providers: [CoursesService, CourseWordsService, HomeworkService, QuestionsService, SentenceGrammarService, QuestionReportsService],
  exports: [CoursesService, CourseWordsService, SentenceGrammarService, QuestionReportsService]
})
export class CoursesModule {}
