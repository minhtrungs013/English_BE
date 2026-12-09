import { BadGatewayException, BadRequestException, Body, Controller, Get, HttpCode, HttpException, HttpStatus, Injectable, Logger, Module, Post, ServiceUnavailableException, UploadedFile, UseInterceptors } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { openaiKey, openaiTranscribe, transcribeModel, type AudioFile } from '../audit/openai';
import { UserId } from '../auth/auth.decorators';
import { ProfileModule } from '../profile/profile.module';
import { ProfileService } from '../profile/profile.service';

/** The recorders browsers and phones make: webm/ogg (Chrome, Firefox), mp4/m4a (Safari, iOS), wav, mp3. */
const AUDIO_TYPES = /^audio\/(webm|ogg|mp4|m4a|x-m4a|aac|mpeg|mp3|wav|x-wav|wave)$|^video\/(webm|mp4)$/;

export class TranscribeDto {
  /** Words the recording may contain (e.g. the phrase being practised), to help the model spell them. */
  @IsOptional() @IsString() @MaxLength(500) hint?: string;
}

@Injectable()
export class SpeechService {
  private readonly log = new Logger('Speech');

  constructor(private readonly config: ConfigService, private readonly profile: ProfileService) {}

  private get key() { return openaiKey(this.config); }
  /** The longest recording the app lets you make (the client stops there). */
  get maxSeconds() { return Number(this.config.get<string>('SPEECH_MAX_SECONDS')) || 60; }
  /** The biggest file accepted; OpenAI takes up to 25 MB. */
  static maxBytes() { return (Number(process.env.SPEECH_MAX_MB) || 5) * 1024 * 1024; }

  /** Whether recordings go to OpenAI (otherwise the app uses the browser's speech recognition), and today's count. */
  async status(user: string) {
    const { used, limit } = await this.profile.dailyStatus(user, 'speech');
    return { enabled: !!this.key, maxSeconds: this.maxSeconds, used, limit };
  }

  async transcribe(user: string, file: AudioFile | undefined, hint?: string): Promise<{ text: string; used: number; limit: number }> {
    if (!this.key) throw new ServiceUnavailableException('Speech to text isn’t set up yet.');
    if (!file?.buffer?.length) throw new BadRequestException('Send the recording as "file".');
    if (!AUDIO_TYPES.test((file.mimetype || '').split(';')[0])) throw new BadRequestException('This isn’t an audio file the app can read.');
    if (!(await this.profile.useDaily(user, 'speech'))) {
      const { limit } = await this.profile.dailyStatus(user, 'speech');
      throw new HttpException({ statusCode: 429, error: 'Daily limit reached', message: limit ? 'You’ve used all ' + limit + ' recordings for today. Try again tomorrow.' : 'This isn’t included in your plan.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    let text: string;
    try {
      text = await openaiTranscribe(this.key, transcribeModel(this.config), file, { signal: AbortSignal.timeout(30_000), detail: Math.round(file.buffer.length / 1024) + ' KB', prompt: hint });
    } catch (e) {
      this.log.warn('Transcription failed: ' + String(e).slice(0, 300));
      await this.profile.refundDaily(user, 'speech');
      throw new BadGatewayException('Couldn’t turn the recording into text. Try again.');
    }
    const { used, limit } = await this.profile.dailyStatus(user, 'speech');
    return { text, used, limit };
  }
}

@ApiTags('speech')
@ApiBearerAuth()
@Controller('speech')
export class SpeechController {
  constructor(private readonly speech: SpeechService) {}

  /** Is speech to text on, the longest recording, today's count and limit: GET /api/speech */
  @Get()
  status(@UserId() user: string) {
    return this.speech.status(user);
  }

  /** A recording (multipart field "file") → { text }: POST /api/speech/transcribe */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('transcribe')
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: SpeechService.maxBytes(), files: 1 } }))
  transcribe(@UserId() user: string, @UploadedFile() file: AudioFile | undefined, @Body() dto: TranscribeDto) {
    return this.speech.transcribe(user, file, dto.hint);
  }
}

@Module({
  imports: [ProfileModule],
  controllers: [SpeechController],
  providers: [SpeechService]
})
export class SpeechModule {}
